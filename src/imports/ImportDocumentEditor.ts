import * as vscode from "vscode";
import { logger, settingsFor } from "../utils";
import { DiagnosticPosition, DiagnosticPositionsByPath, DiagnosticPositionsByStatement, ModuleImport, QualifiedNameReplacement } from "../types";
import { EditFailure, EditOutcome } from "./EditOutcome";
import { ImportFormatter } from "./ImportFormatter";
import { verifyOrganizedRewrite } from "./ImportRewriteGuard";
import { scanModuleImports } from "./ImportScanner";
import { gapBelowImports } from "./importSpacing";
import { LINE_SPLIT } from "./lineClassification";
import { resolveEol } from "./lineEndings";
import { findModuleBody } from "./moduleBody";
import { moveImportsUp } from "./moveImportsUp";
import { buildOrganizedContent } from "./organizedContent";
import { buildPreservedContent } from "./preservedContent";
import { RebuildOptions, rebuildOptionsFrom } from "./RebuildOptions";
import { minimalSplice, positionAt } from "./textSplices";
import { WriteQueue } from "./WriteQueue";

/** For a caller that cannot name the diagnostic behind a path. */
const NO_DIAGNOSTIC_POSITIONS: DiagnosticPositionsByPath = new Map();

/** The log lines for the ways an edit can end. */
interface EditMessages {
    applied: string;
    failed: string;
    errored: string;
}

/**
 * Applies the import edits of a document: new imports, moved ones, Optimize
 * Imports and the empty lines below the block. Every public writer waits for the
 * writes ahead of it, see WriteQueue.
 *
 * ImportPathConverter converts an import between its path forms, and is the one
 * other writer of import lines.
 */
export class ImportDocumentEditor {
    private readonly writes = new WriteQueue();

    constructor(private readonly formatter: ImportFormatter) {}

    /**
     * Whether moveImportUp would change the document: the file has the import
     * that `importStatement` names below the import that `diagnosticPosition`
     * reports on, and a move can fix the error.
     */
    canMoveImportUp(document: vscode.TextDocument, importStatement: string, diagnosticPosition: DiagnosticPosition): boolean {
        const text = document.getText();
        return this.textWithImportMovedUp(document, text, importStatement, diagnosticPosition) !== text;
    }

    /**
     * Moves the import that `importStatement` names directly above the import
     * that `diagnosticPosition` reports on. Rejected also when the document no
     * longer has a move to make.
     */
    async moveImportUp(document: vscode.TextDocument, importStatement: string, diagnosticPosition: DiagnosticPosition): Promise<EditOutcome> {
        return this.writes.run(document, async () => {
            const text = document.getText();
            const target = this.textWithImportMovedUp(document, text, importStatement, diagnosticPosition);
            if (target === text) {
                logger.debug("ImportDocumentEditor", "No import to move up");
                return "rejected";
            }

            return this.applyRebuiltText(document, text, target, [], {
                unchanged: "No import to move up",
                refuse: "Refusing to move an import up",
                applied: "Moved an import up",
                failed: "Failed to move an import up",
                errored: "Error moving an import up",
            });
        });
    }

    private textWithImportMovedUp(document: vscode.TextDocument, text: string, importStatement: string, diagnosticPosition: DiagnosticPosition): string {
        const path = this.formatter.extractPathFromImport(importStatement);
        return path ? moveImportsUp({ text, diagnosticPositionsByPath: new Map([[path, [diagnosticPosition]]]) }, resolveEol(document, text)).text : text;
    }

    /**
     * Replaces an identifier with its qualified name. False when the edit is
     * rejected, and when the line is no longer the one the replacement was
     * offered for.
     */
    async replaceWithQualifiedName(document: vscode.TextDocument, { identifier, qualifiedName, position, lineText }: QualifiedNameReplacement): Promise<boolean> {
        return this.writes.run(document, async () => {
            const { line, character } = position;
            if (document.getText().split(LINE_SPLIT)[line] !== lineText) {
                logger.debug("ImportDocumentEditor", `No replacement of ${identifier}: its line changed`);
                return false;
            }

            const edit = new vscode.WorkspaceEdit();
            edit.replace(document.uri, new vscode.Range(new vscode.Position(line, character), new vscode.Position(line, character + identifier.length)), qualifiedName);
            return this.applyEdit(edit, {
                applied: "Replaced an identifier with its qualified name",
                failed: "Failed to replace an identifier",
                errored: "Error replacing an identifier",
            });
        });
    }

    /**
     * Writes an import as the first line of a module's body.
     *
     * @returns 1, 0 when the body already has it, or "rejected", also when the
     *   document no longer has a body for it, see findModuleBody.
     */
    async addImportToModule(document: vscode.TextDocument, { importStatement, moduleChain }: ModuleImport): Promise<number | EditFailure> {
        return this.writes.run(document, async () => {
            const text = document.getText();
            const body = findModuleBody(text, moduleChain);
            if (!body) {
                logger.warn("ImportDocumentEditor", `No place for an import in module ${moduleChain.join(".")}`);
                return "rejected";
            }
            const path = this.formatter.extractPathFromImport(importStatement);
            if (path && body.importedPaths.has(path)) {
                return 0;
            }

            const edit = new vscode.WorkspaceEdit();
            edit.insert(document.uri, new vscode.Position(body.firstLine, 0), body.indent + importStatement + resolveEol(document, text));
            const isApplied = await this.applyEdit(edit, {
                applied: `Added an import to module ${moduleChain.join(".")}`,
                failed: "Failed to add an import to a module",
                errored: "Error adding an import to a module",
            });
            return isApplied ? 1 : "rejected";
        });
    }

    /**
     * Writes the statements whose paths the document does not already import. The
     * `behavior.preserveImportLocations` setting decides between
     * buildPreservedContent and buildOrganizedContent.
     *
     * @param diagnosticPositionsByStatement The start positions of the diagnostics
     *   that asked for each statement, keyed on the statement as it appears in
     *   `importStatements`.
     * @returns The number of imports written, 0 when the document already has
     *   them all, or why the document was left unchanged.
     */
    async addImportsToDocument(document: vscode.TextDocument, importStatements: string[], diagnosticPositionsByStatement?: DiagnosticPositionsByStatement): Promise<number | EditFailure> {
        return this.writes.run(document, () => this.applyImports(document, importStatements, diagnosticPositionsByStatement));
    }

    private async applyImports(document: vscode.TextDocument, importStatements: string[], diagnosticPositionsByStatement?: DiagnosticPositionsByStatement): Promise<number | EditFailure> {
        logger.info("ImportDocumentEditor", `Adding ${importStatements.length} import statements to document`);

        const config = settingsFor(document.uri);
        const preserveImportLocations = config.get<boolean>("behavior.preserveImportLocations", true);
        const options = rebuildOptionsFrom(config, document);

        logger.debug(
            "ImportDocumentEditor",
            `Import statements received:${preserveImportLocations ? " (locations will be preserved)" : ""} Sort: ${options.sortAlphabetically} Grouping: ${options.importGrouping}`,
        );
        importStatements.forEach((statement) => {
            logger.debug("ImportDocumentEditor", `- ${statement}`);
        });

        const text = document.getText();
        const diagnosticPositionsByPath = this.missingPaths(text, importStatements, diagnosticPositionsByStatement);
        const requestedPaths = [...diagnosticPositionsByPath.keys()];
        if (requestedPaths.length === 0) {
            logger.debug("ImportDocumentEditor", "No new imports needed, skipping update");
            return 0;
        }

        const target = preserveImportLocations
            ? this.buildPreservedContent(text, requestedPaths, options, diagnosticPositionsByPath)
            : this.buildOrganizedContent(text, requestedPaths, options, diagnosticPositionsByPath);

        // There are paths to add, so a null means that the splices collided.
        if (target === null) {
            logger.error("ImportDocumentEditor", "Refusing to update imports: the rebuilt text could not be composed");
            return "refused";
        }

        const outcome = await this.applyRebuiltText(document, text, target, requestedPaths, {
            unchanged: "No import changes needed, skipping update",
            refuse: "Refusing to update imports",
            applied: "Successfully updated imports in document",
            failed: "Failed to update imports in document",
            errored: "Error updating imports",
        });
        return outcome === "applied" ? requestedPaths.length : outcome;
    }

    /**
     * The paths of `importStatements` that `text` does not import, each with the
     * positions of the diagnostics that asked for it. Two statements can have the
     * same path, which then gets the positions of both.
     */
    private missingPaths(text: string, importStatements: string[], diagnosticPositionsByStatement?: DiagnosticPositionsByStatement): Map<string, DiagnosticPosition[]> {
        // The unfiltered scan, because a pinned import is an import too.
        const existingPaths = new Set(scanModuleImports(text.split(LINE_SPLIT)).map((imp) => imp.path));

        const missing = new Map<string, DiagnosticPosition[]>();
        for (const statement of importStatements) {
            const path = this.formatter.extractPathFromImport(statement);
            if (path && !existingPaths.has(path)) {
                logger.debug("ImportDocumentEditor", `New import needed: ${path}`);
                missing.set(path, [...(missing.get(path) ?? []), ...(diagnosticPositionsByStatement?.get(statement) ?? [])]);
            }
        }
        return missing;
    }

    /** See buildPreservedContent in preservedContent.ts. */
    buildPreservedContent(text: string, additionalPaths: string[], options: RebuildOptions, diagnosticPositionsByPath: DiagnosticPositionsByPath = NO_DIAGNOSTIC_POSITIONS): string | null {
        return buildPreservedContent(this.formatter, text, additionalPaths, options, diagnosticPositionsByPath);
    }

    /** See buildOrganizedContent in organizedContent.ts. */
    buildOrganizedContent(text: string, additionalPaths: string[], options: RebuildOptions, diagnosticPositionsByPath: DiagnosticPositionsByPath = NO_DIAGNOSTIC_POSITIONS): string | null {
        return buildOrganizedContent(this.formatter, text, additionalPaths, options, diagnosticPositionsByPath);
    }

    /**
     * Rebuilds the document's import block in one atomic edit, see
     * buildOrganizedContent. Unlike addImportsToDocument it reorganizes the block
     * even when no path is new.
     */
    async organizeImports(document: vscode.TextDocument, additionalPaths: string[], diagnosticPositionsByPath: DiagnosticPositionsByPath = NO_DIAGNOSTIC_POSITIONS): Promise<EditOutcome> {
        return this.writes.run(document, async () => {
            const options = rebuildOptionsFrom(settingsFor(document.uri), document);
            const text = document.getText();
            const organized = this.buildOrganizedContent(text, additionalPaths, options, diagnosticPositionsByPath);

            if (organized === null) {
                logger.debug("ImportDocumentEditor", "No import changes needed by organize");
                return "applied";
            }

            return this.applyRebuiltText(document, text, organized, additionalPaths, {
                unchanged: "No import changes needed by organize",
                refuse: "Refusing to organize imports",
                applied: "Organized imports in document",
                failed: "Failed to organize imports",
                errored: "Error organizing imports",
            });
        });
    }

    /**
     * Applies a rebuilt document text as one minimal edit, after the rewrite guard
     * has checked it, and then sets the empty lines below the imports.
     *
     * @param text The exact string that the rebuild read, because the offsets of
     *   the edit are measured in it. The document can have changed since.
     */
    private async applyRebuiltText(
        document: vscode.TextDocument,
        text: string,
        target: string,
        requestedPaths: readonly string[],
        messages: EditMessages & { unchanged: string; refuse: string },
    ): Promise<EditOutcome> {
        const splice = minimalSplice(text, target);
        if (!splice) {
            logger.debug("ImportDocumentEditor", messages.unchanged);
            return "applied";
        }

        const refusal = verifyOrganizedRewrite(text, target, requestedPaths);
        if (refusal) {
            logger.error("ImportDocumentEditor", `${messages.refuse}: ${refusal}`);
            return "refused";
        }

        const edit = new vscode.WorkspaceEdit();
        edit.replace(document.uri, new vscode.Range(positionAt(text, splice.start), positionAt(text, splice.end)), splice.newText);
        if (!(await this.applyEdit(edit, messages))) {
            return "rejected";
        }

        await this.applyEmptyLinesAfterImports(document);
        return "applied";
    }

    /** Applies `edit` and logs the outcome. False when VS Code rejects the edit or throws. */
    private async applyEdit(edit: vscode.WorkspaceEdit, messages: EditMessages): Promise<boolean> {
        try {
            const success = await vscode.workspace.applyEdit(edit);
            logger.info("ImportDocumentEditor", success ? messages.applied : messages.failed);
            return success;
        } catch (error) {
            logger.error("ImportDocumentEditor", `${messages.errored}: ${error}`, error);
            return false;
        }
    }

    /**
     * The edits that would give the file the configured number of empty lines
     * after its imports, or an empty array when it already has them. The save path
     * hands them to VS Code as part of the save, because an edit after the save
     * would leave the tab dirty.
     */
    computeEmptyLinesAfterImportsEdits(document: vscode.TextDocument): vscode.TextEdit[] {
        const emptyLinesAfterImports = settingsFor(document.uri).get<number>("behavior.emptyLinesAfterImports", 1);

        // A negative value means "leave the spacing alone". Checked before the
        // rounding, which would make a 0 of -0.4.
        if (emptyLinesAfterImports < 0) {
            logger.debug("ImportDocumentEditor", `Preserving the existing spacing (emptyLinesAfterImports is ${emptyLinesAfterImports})`);
            return [];
        }

        // A settings.json edited by hand can hold a fraction, which no count of
        // lines can reach: each save would ask for another edit.
        const targetEmptyLines = Math.round(emptyLinesAfterImports);
        logger.debug("ImportDocumentEditor", `Ensuring ${targetEmptyLines} empty lines after imports`);

        const text = document.getText();
        const gap = gapBelowImports(text.split(LINE_SPLIT));
        if (!gap) {
            logger.debug("ImportDocumentEditor", "No imports found or no content after them, skipping spacing adjustment");
            return [];
        }

        const lineDifference = targetEmptyLines - gap.count;
        if (lineDifference === 0) {
            logger.debug("ImportDocumentEditor", `Already has ${targetEmptyLines} empty lines after imports`);
            return [];
        }

        const start = new vscode.Position(gap.start, 0);
        if (lineDifference > 0) {
            logger.info("ImportDocumentEditor", `Adding ${lineDifference} empty lines after imports`);
            return [vscode.TextEdit.insert(start, resolveEol(document, text).repeat(lineDifference))];
        }
        logger.info("ImportDocumentEditor", `Removing ${-lineDifference} empty lines after imports`);
        return [vscode.TextEdit.delete(new vscode.Range(start, new vscode.Position(gap.start - lineDifference, 0)))];
    }

    /** Applies the spacing edits inside a write that already runs, so it does not wait in the queue. */
    private async applyEmptyLinesAfterImports(document: vscode.TextDocument): Promise<void> {
        const edits = this.computeEmptyLinesAfterImportsEdits(document);
        if (edits.length === 0) {
            return;
        }

        const edit = new vscode.WorkspaceEdit();
        edit.set(document.uri, edits);
        await this.applyEdit(edit, {
            applied: "Successfully adjusted spacing after imports",
            failed: "Failed to adjust spacing",
            errored: "Error adjusting spacing",
        });
    }
}
