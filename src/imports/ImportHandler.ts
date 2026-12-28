import * as vscode from "vscode";
import {
    DiagnosticPosition,
    DiagnosticPositionsByPath,
    DiagnosticPositionsByStatement,
    ImportSuggestion,
    MissingImports,
    ModuleImport,
    QualifiedNameReplacement,
    QualifiedNameSuggestion,
} from "../types";
import { EditFailure, EditOutcome } from "./EditOutcome";
import { ImportFormatter } from "./ImportFormatter";
import { ImportSuggestionExtractor } from "./ImportSuggestionExtractor";
import { ImportDocumentEditor } from "./ImportDocumentEditor";
import { MessageDocument } from "./ModuleOwnerResolver";
import { SymbolLookup } from "./SymbolLookup";

/**
 * The way in to import handling: suggestion extraction, document editing and
 * formatting behind one object.
 *
 * Go through this rather than around it: the parts read and write one syntax
 * because they share the formatter that this builds.
 */
export class ImportHandler {
    private formatter: ImportFormatter;
    private suggestionExtractor: ImportSuggestionExtractor;
    private documentEditor: ImportDocumentEditor;

    constructor(private outputChannel: vscode.OutputChannel) {
        this.formatter = new ImportFormatter();
        this.suggestionExtractor = new ImportSuggestionExtractor(this.formatter);
        this.documentEditor = new ImportDocumentEditor(outputChannel, this.formatter);
    }

    /**
     * @param document The document the message was reported on. Pass it
     *   wherever one exists: the suggestion carries a formatted statement, whose
     *   path depends on the document and whose syntax is resource-scoped.
     * @param symbols Pass one instance for all the messages of a pass.
     */
    async extractImportSuggestions(errorMessage: string, document?: MessageDocument, symbols?: SymbolLookup): Promise<ImportSuggestion[]> {
        return this.suggestionExtractor.extractImportSuggestions(errorMessage, document, symbols);
    }

    /** @param resource The document the message was reported on. */
    extractQualifiedNameSuggestions(errorMessage: string, resource?: vscode.Uri): QualifiedNameSuggestion[] {
        return this.suggestionExtractor.extractQualifiedNameSuggestions(errorMessage, resource);
    }

    /** @returns The number of imports written, 0 when none was missing, or why the document was left unchanged. */
    async addImportsToDocument(document: vscode.TextDocument, importStatements: string[], diagnosticPositionsByStatement?: DiagnosticPositionsByStatement): Promise<number | EditFailure> {
        return this.documentEditor.addImportsToDocument(document, importStatements, diagnosticPositionsByStatement);
    }

    /**
     * Writes an import into the body of a module of the file.
     *
     * @returns 1, 0 when the body already has it, or why the document was left unchanged.
     */
    async addImportToModule(document: vscode.TextDocument, moduleImport: ModuleImport): Promise<number | EditFailure> {
        return this.documentEditor.addImportToModule(document, moduleImport);
    }

    /**
     * Rebuilds the document's import block in one atomic edit: existing
     * imports plus the given additional paths, deduplicated, grouped,
     * sorted, and formatted per settings.
     *
     * @param diagnosticPositionsByPath Pass whatever produced `additionalPaths`
     *   reported, where it came from diagnostics. Without it a pinned import
     *   the compiler is reporting on cannot be told from one that already
     *   resolves, and an added path can land below the statement it was added
     *   for.
     */
    async organizeImports(document: vscode.TextDocument, additionalPaths: string[], diagnosticPositionsByPath?: DiagnosticPositionsByPath): Promise<EditOutcome> {
        return this.documentEditor.organizeImports(document, additionalPaths, diagnosticPositionsByPath);
    }

    /**
     * Whether the error at `diagnosticPosition` is fixed by a move of an import
     * that the file already has. False when the file does not import the path.
     */
    canMoveImportUp(document: vscode.TextDocument, importStatement: string, diagnosticPosition: DiagnosticPosition): boolean {
        return this.documentEditor.canMoveImportUp(document, importStatement, diagnosticPosition);
    }

    /**
     * Moves an import of the file directly above the import that the diagnostic
     * reports on. Rejected also when the document no longer has a move to make.
     */
    async moveImportUp(document: vscode.TextDocument, importStatement: string, diagnosticPosition: DiagnosticPosition): Promise<EditOutcome> {
        return this.documentEditor.moveImportUp(document, importStatement, diagnosticPosition);
    }

    /** Replaces an identifier with its qualified name. False when the document did not change. */
    async replaceWithQualifiedName(document: vscode.TextDocument, replacement: QualifiedNameReplacement): Promise<boolean> {
        return this.documentEditor.replaceWithQualifiedName(document, replacement);
    }

    async extractImportsFromDiagnostics(diagnostics: readonly vscode.Diagnostic[], document?: MessageDocument): Promise<MissingImports> {
        return this.suggestionExtractor.extractImportsFromDiagnostics(diagnostics, document);
    }

    /**
     * The edits that would give the file the configured number of empty lines
     * after its import block, without applying them. For the save participant,
     * which hands them to VS Code so they land as part of the save.
     *
     * There is no applying counterpart on the facade: the only callers that
     * apply the spacing themselves are inside ImportDocumentEditor, at the end
     * of adding and organizing imports.
     */
    computeEmptyLinesAfterImportsEdits(document: vscode.TextDocument): vscode.TextEdit[] {
        return this.documentEditor.computeEmptyLinesAfterImportsEdits(document);
    }
}
