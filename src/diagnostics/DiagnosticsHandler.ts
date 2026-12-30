import * as vscode from "vscode";
import * as path from "path";
import { logger, settingsFor } from "../utils";
import { DiagnosticPosition, ImportSuggestion, ModuleImport } from "../types";
import { EditFailure, editFailureReason, ImportHandler, readUnchanged, SymbolLookup } from "../imports";

/** A number of imports in words, as the import messages show it. */
export function importCount(count: number): string {
    return count === 1 ? "1 import" : `${count} imports`;
}

/** What one import pass did to a document. */
export interface ImportPassResult {
    /** How many imports the document gained. */
    written: number;
    /** The imports that the document did not get because an edit failed. */
    failed?: { count: number; reason: EditFailure };
    /** Whether a diagnostic had several options that only the user can pick from. */
    needsChoice: boolean;
}

/**
 * Turns the Verse compiler's diagnostics into imports, with one debounce timer per
 * document. It writes only the suggestions that need no choice of the user: a lone
 * one with high confidence, or the one that an auto_ strategy picks.
 */
export class DiagnosticsHandler {
    private importHandler: ImportHandler;
    /** The passes in progress, by document. */
    private runningPasses: Map<string, Promise<ImportPassResult>> = new Map();
    /** The documents whose diagnostics changed while their pass was running. */
    private changedDuringPass = new Set<string>();
    private pendingTimers: Map<string, NodeJS.Timeout> = new Map();
    private delayMs: number = 1000;
    private disposed = false;

    constructor(
        importHandler: ImportHandler,
        // False when nothing suppresses auto-import for the document. Asked when a
        // debounce timer fires, so that a snooze or a closed file also stops an
        // import that already waits.
        private isAutoImportSuppressed: (uri: vscode.Uri) => boolean,
    ) {
        this.importHandler = importHandler;
        logger.debug("DiagnosticsHandler", `Initialized with ${this.delayMs}ms delay`);
    }

    /**
     * Whether a diagnostics URI is a Verse file the extension may edit. Diagnostics
     * also come for VS Code's internal documents, which throw on openTextDocument,
     * and for Epic's *.digest.verse files, which must never be edited.
     */
    static shouldProcessUri(uri: { scheme: string; fsPath: string }): boolean {
        if (uri.scheme !== "file") {
            return false;
        }
        const fsPath = uri.fsPath.toLowerCase();
        return fsPath.endsWith(".verse") && !fsPath.endsWith(".digest.verse");
    }

    /**
     * Whether a diagnostics URI is inside the configured auto-import scope. The
     * Verse LSP publishes diagnostics for the whole project. Call this before
     * opening the document, because the open already brings the file into the
     * workspace.
     *
     * An unrecognized scope acts as "openFiles", the default.
     *
     * @param visibility URI strings, with `openUris` from the open tabs.
     * vscode.workspace.textDocuments also holds the documents that an extension
     * opened, so it would admit the whole project.
     */
    static isUriInScope(uri: { toString(): string }, scope: string, visibility: { openUris: readonly string[]; activeUri?: string }): boolean {
        if (!DiagnosticsHandler.scopeRestrictsDocuments(scope)) {
            return true;
        }
        // Windows paths ignore case, so two spellings of a URI that differ only
        // in case name the same file.
        const target = uri.toString().toLowerCase();
        const isActive = visibility.activeUri?.toLowerCase() === target;
        if (scope === "activeFile") {
            return isActive;
        }
        // The active document counts as open even when no tab reports it, because
        // the API gives no input for some kinds of tab.
        return isActive || visibility.openUris.some((openUri) => openUri.toLowerCase() === target);
    }

    /** Whether a scope narrows anything at all. If not, a caller need not collect the visibility. */
    static scopeRestrictsDocuments(scope: string): boolean {
        return scope !== "allFiles";
    }

    /**
     * The files the user has in an editor at this moment, as the `visibility`
     * that isUriInScope reads. Both sides of a diff editor count.
     */
    static openFiles(): { openUris: string[]; activeUri?: string } {
        const openUris = vscode.window.tabGroups.all
            .flatMap((group) => group.tabs)
            .flatMap((tab) => DiagnosticsHandler.tabUris(tab))
            .map((uri) => uri.toString());
        return { openUris, activeUri: vscode.window.activeTextEditor?.document.uri.toString() };
    }

    /**
     * The files that a tab shows: none when it holds no text editor, and the
     * original before the modified one for a diff editor.
     */
    static tabUris({ input }: Pick<vscode.Tab, "input">): vscode.Uri[] {
        if (input instanceof vscode.TabInputText) {
            return [input.uri];
        }
        return input instanceof vscode.TabInputTextDiff ? [input.original, input.modified] : [];
    }

    /**
     * Whether a document that was in scope when its diagnostics arrived may still
     * be edited when the debounce timer fires. Every scope but "allFiles" needs it
     * to be open still. Under "activeFile" it need not have the focus, because that
     * scope means the file the user was in when the error came.
     */
    static isStillEditable(uri: vscode.Uri): boolean {
        const scope = settingsFor().get<string>("general.autoImportScope", "openFiles");
        return !DiagnosticsHandler.scopeRestrictsDocuments(scope) || DiagnosticsHandler.isUriInScope(uri, "openFiles", DiagnosticsHandler.openFiles());
    }

    /**
     * Arms the debounce timer for a document, cancelling the one it already
     * has. While that document is already being processed, the timer waits for
     * the end of the pass. The import happens when the timer expires, long
     * after this returns.
     */
    async handle(document: vscode.TextDocument) {
        // The caller awaits openTextDocument first, so it can arrive here after
        // dispose().
        if (this.disposed) {
            return;
        }

        // The full URI and never the basename, because module folders can hold
        // files of the same name.
        const documentKey = document.uri.toString();
        const displayName = path.basename(document.uri.fsPath);

        logger.trace("DiagnosticsHandler", `Received diagnostics for ${displayName}`);

        const existingTimer = this.pendingTimers.get(documentKey);
        if (existingTimer) {
            clearTimeout(existingTimer);
            this.pendingTimers.delete(documentKey);
            logger.trace("DiagnosticsHandler", `Cancelled pending timer for ${displayName} (debouncing)`);
        }

        if (this.runningPasses.has(documentKey)) {
            logger.debug("DiagnosticsHandler", `Already processing ${displayName}, the timer starts after the pass`);
            this.changedDuringPass.add(documentKey);
            return;
        }

        logger.debug("DiagnosticsHandler", `Starting debounce timer (${this.delayMs}ms) for ${displayName}`);

        const timer = setTimeout(async () => {
            this.pendingTimers.delete(documentKey);
            if (this.runningPasses.has(documentKey)) {
                this.changedDuringPass.add(documentKey);
                return;
            }
            try {
                const { written, failed, needsChoice } = await this.runPass(
                    document,
                    () => settingsFor(document.uri).get<boolean>("general.autoImport", true) && !this.isAutoImportSuppressed(document.uri),
                );

                if (failed) {
                    vscode.window.showWarningMessage(`Could not add ${importCount(failed.count)} to ${displayName}. ${editFailureReason(failed.reason)}`);
                }
                if (written > 0) {
                    vscode.window.setStatusBarMessage(`Added ${importCount(written)} to ${displayName}`, 3000);
                }

                if (needsChoice) {
                    vscode.window.setStatusBarMessage(`Multiple import options available - use quick fixes (Ctrl+.)`, 5000);
                }
            } catch (error) {
                logger.error("DiagnosticsHandler", "Error processing diagnostics", error);
                vscode.window.showErrorMessage(`Failed to add imports to ${displayName}: ${error instanceof Error ? error.message : String(error)}`);
            }
        }, this.delayMs);

        this.pendingTimers.set(documentKey, timer);
    }

    /**
     * Adds the imports that a document's current diagnostics ask for, without the
     * debounce delay. For an explicit request, so it also runs while automatic
     * imports are off or snoozed. The caller reports the result.
     */
    async importNow(document: vscode.TextDocument): Promise<ImportPassResult> {
        const documentKey = document.uri.toString();

        // Two passes at once would each compute an edit that lacks the other's
        // imports, so the armed one is replaced and the running one is awaited.
        clearTimeout(this.pendingTimers.get(documentKey));
        this.pendingTimers.delete(documentKey);
        while (this.runningPasses.has(documentKey)) {
            await this.runningPasses.get(documentKey)?.catch(() => undefined);
        }

        return this.runPass(document, () => true);
    }

    private async runPass(document: vscode.TextDocument, isImportAllowed: () => boolean): Promise<ImportPassResult> {
        const documentKey = document.uri.toString();
        const pass = this.importFromDiagnostics(document, isImportAllowed).finally(() => {
            this.runningPasses.delete(documentKey);
            logger.trace("DiagnosticsHandler", `Finished processing ${path.basename(document.uri.fsPath)}`);
            if (this.changedDuringPass.delete(documentKey)) {
                void this.handle(document);
            }
        });
        this.runningPasses.set(documentKey, pass);
        return pass;
    }

    /**
     * @param isImportAllowed when it answers false, nothing is written and the
     *   result says only whether the user has options to pick from. Asked after
     *   the lookups, so that a toggle or a snooze during them still applies.
     */
    private async importFromDiagnostics(document: vscode.TextDocument, isImportAllowed: () => boolean): Promise<ImportPassResult> {
        const displayName = path.basename(document.uri.fsPath);
        logger.debug("DiagnosticsHandler", `Processing diagnostics for ${displayName}`);

        const multiOptionStrategy = settingsFor(document.uri).get<string>("behavior.multiOptionStrategy", "quickfix");

        const autoImportSuggestions = new Set<string>();
        // Placement needs the position to tell an import that failed to resolve
        // from one that only looks like it (ImportDocumentEditor.isDiagnosed). The
        // set and the map are filled in one function, because a statement without a
        // position counts as one that no diagnostic asked for.
        const diagnosticPositionsByStatement = new Map<string, DiagnosticPosition[]>();
        const moduleImports = new Map<string, ModuleImport>();
        const recordSuggestion = ({ importStatement: statement, moduleChain }: ImportSuggestion, diagnostic: vscode.Diagnostic): void => {
            if (moduleChain) {
                moduleImports.set(`${moduleChain.join(".")} ${statement}`, { importStatement: statement, moduleChain });
                return;
            }
            autoImportSuggestions.add(statement);
            const start = { line: diagnostic.range.start.line, character: diagnostic.range.start.character };
            diagnosticPositionsByStatement.set(statement, [...(diagnosticPositionsByStatement.get(statement) ?? []), start]);
        };
        let hasMultiOptionSuggestions = false;
        let hasSeveralOwners = false;

        const suggestionsByDiagnostic = await readUnchanged(document, () => this.suggestionsByDiagnostic(document));
        const mayImport = isImportAllowed();

        for (const [diagnostic, suggestions] of suggestionsByDiagnostic) {
            if (suggestions.length === 0) {
                continue;
            }

            const configured = suggestions.find(({ isConfigured }) => isConfigured);
            if (suggestions.length > 1 && !configured) {
                hasMultiOptionSuggestions = true;
                logger.debug("DiagnosticsHandler", `Multi-option diagnostic found with ${suggestions.length} suggestions - will use quick fixes`);

                if (suggestions.some(({ isOneOfSeveralOwners }) => isOneOfSeveralOwners)) {
                    hasSeveralOwners = true;
                } else if (multiOptionStrategy.startsWith("auto_")) {
                    const selectedSuggestion = this.selectBestSuggestion(suggestions, multiOptionStrategy);
                    if (selectedSuggestion && mayImport) {
                        recordSuggestion(selectedSuggestion, diagnostic);
                        logger.debug("DiagnosticsHandler", `Auto-selected: ${selectedSuggestion.importStatement}`);
                    }
                }
                // ImportCodeActionProvider offers the options instead.
                continue;
            }

            const suggestion = configured ?? suggestions[0];
            if (mayImport && suggestion.confidence === "high") {
                logger.debug("DiagnosticsHandler", `Adding high-confidence import: ${suggestion.importStatement}`);
                recordSuggestion(suggestion, diagnostic);
            } else {
                logger.debug("DiagnosticsHandler", `Low confidence or auto-import disabled - will use quick fix for: ${suggestion.importStatement}`);
            }
        }

        // dispose() cannot cancel a callback that already started, so it is asked
        // again before the edit.
        if (this.disposed) {
            logger.debug("DiagnosticsHandler", `Discarding diagnostics for ${displayName}: handler disposed`);
            return { written: 0, needsChoice: false };
        }

        const needsChoice = multiOptionStrategy !== "disabled" && (hasSeveralOwners || (hasMultiOptionSuggestions && multiOptionStrategy === "quickfix"));
        const requested = autoImportSuggestions.size + moduleImports.size;
        if (requested === 0) {
            return { written: 0, needsChoice };
        }

        logger.info("DiagnosticsHandler", `Auto-importing ${requested} statements`);
        autoImportSuggestions.forEach((imp) => {
            logger.debug("DiagnosticsHandler", `Will auto-import: ${imp}`);
        });

        const result: ImportPassResult = { written: 0, needsChoice };
        const record = (outcome: number | EditFailure, count: number): void => {
            if (typeof outcome === "number") {
                result.written += outcome;
                return;
            }
            logger.warn("DiagnosticsHandler", `Failed to auto-import ${count} statements to ${displayName}: ${outcome}`);
            result.failed = { count: (result.failed?.count ?? 0) + count, reason: result.failed?.reason ?? outcome };
        };
        if (autoImportSuggestions.size > 0) {
            record(await this.importHandler.addImportsToDocument(document, Array.from(autoImportSuggestions), diagnosticPositionsByStatement), autoImportSuggestions.size);
        }
        for (const moduleImport of moduleImports.values()) {
            record(await this.importHandler.addImportToModule(document, moduleImport), 1);
        }
        return result;
    }

    /** The current diagnostics of a document, each with the imports it suggests. */
    private suggestionsByDiagnostic(document: vscode.TextDocument): Promise<[vscode.Diagnostic, ImportSuggestion[]][]> {
        const symbols = new SymbolLookup();
        // All at once, so that the time limit of a lookup counts one time for
        // the pass and not one time for each diagnostic.
        return Promise.all(
            vscode.languages.getDiagnostics(document.uri).map(async (diagnostic): Promise<[vscode.Diagnostic, ImportSuggestion[]]> => {
                // Caught here so that one diagnostic that fails does not
                // cost the file the imports of the others.
                try {
                    return [diagnostic, await this.importHandler.extractImportSuggestions(diagnostic.message, document, symbols)];
                } catch (error) {
                    logger.error("DiagnosticsHandler", `Error extracting imports from diagnostic: ${diagnostic.message}`, error);
                    return [diagnostic, []];
                }
            }),
        );
    }

    /** Picks the one suggestion to import from several. An unrecognized strategy takes the first. */
    private selectBestSuggestion(suggestions: ImportSuggestion[], strategy: string): ImportSuggestion | null {
        if (suggestions.length === 0) {
            return null;
        }

        switch (strategy) {
            case "auto_shortest":
                return suggestions.reduce((shortest, current) => (current.importStatement.length < shortest.importStatement.length ? current : shortest));
            case "auto_first":
                return suggestions[0];
            default:
                return suggestions[0];
        }
    }

    /**
     * Sets the debounce delay for timers armed from now on. A timer already
     * pending keeps the delay it was armed with.
     */
    setDelay(delayMs: number) {
        this.delayMs = delayMs;
        logger.info("DiagnosticsHandler", `Diagnostic processing delay set to ${delayMs}ms`);
    }

    /**
     * Cancels every armed debounce timer and refuses further work. The delay is
     * user-configurable, so a timer could otherwise fire long after deactivation.
     */
    dispose(): void {
        this.disposed = true;
        for (const timer of this.pendingTimers.values()) {
            clearTimeout(timer);
        }
        this.pendingTimers.clear();
        logger.debug("DiagnosticsHandler", "Disposed: pending debounce timers cancelled");
    }
}
