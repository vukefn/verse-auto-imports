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
 * Turns the Verse compiler's diagnostics into imports: one debounce timer per
 * document, and on expiry, the suggestions it may act on without asking
 * written into it. A lone suggestion has to be high confidence; one picked out
 * of several by an auto_ strategy does not.
 *
 * Disposable, and registered as one during activation: the delay is
 * user-configurable, so an armed timer outlives teardown by that long unless it
 * is cancelled.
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
        private outputChannel: vscode.OutputChannel,
        importHandler: ImportHandler,
        // Consulted when a debounce timer fires, not when it is scheduled, so
        // a snooze started, or a file closed, while a timer is already pending
        // still suppresses that import. Returns false when nothing is
        // suppressing auto-import for the document.
        // Required rather than defaulted: a call site that forgot it would
        // lose suppression silently at runtime instead of failing the build.
        private isAutoImportSuppressed: (uri: vscode.Uri) => boolean,
    ) {
        this.importHandler = importHandler;
        logger.debug("DiagnosticsHandler", `Initialized with ${this.delayMs}ms delay`);
    }

    /**
     * Whether a diagnostics URI is a Verse file the extension may edit, asked
     * before any document is opened.
     *
     * A diagnostics event also carries VS Code's internal documents - private:
     * replace-preview buffers, git: views - which throw on openTextDocument,
     * and Epic's generated *.digest.verse files, which hold permanent LSP
     * errors and must never be edited.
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
     * Verse LSP publishes diagnostics for the whole project, not only for what
     * is on screen, so without this the extension edits any .verse file the
     * compiler complains about.
     *
     * Call this before opening the document. Opening one is itself the
     * behaviour "openFiles" exists to prevent, since it pulls a file the user
     * never opened into the workspace.
     *
     * An unrecognized scope acts as "openFiles", the default, so a mistyped
     * setting neither disables auto-import nor lets it edit unopened files.
     *
     * @param visibility `openUris` must come from the open tabs, never from
     *   vscode.workspace.textDocuments: that list holds every document opened
     *   programmatically by anything, and this extension's own
     *   ProjectPathScanner opens every .verse file in the project to build the
     *   path cache, so keyed on it "openFiles" admits the whole project. Both
     *   fields hold URI strings, as the rest of the extension keys
     *   per-document state - never fsPath, since two URIs can share a path and
     *   differ in scheme or query.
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
        // The active document counts as open even when no tab reports it, which
        // keeps activeFile a strict subset of openFiles: the API gives no input
        // for some kinds of tab, so openUris can miss the focused file. Without
        // this, tightening the setting one level would let through an edit the
        // looser level blocked.
        return isActive || visibility.openUris.some((openUri) => openUri.toLowerCase() === target);
    }

    /**
     * Whether a scope narrows anything at all, which is what lets a caller skip
     * building a visibility snapshot it will not read.
     *
     * The single definition of that question on purpose: expressing it again at
     * the call site, in the opposite polarity, leaves the cheap path correct
     * only for as long as the two stay exact complements.
     */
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
     * Whether a document that was in scope when its diagnostics arrived may
     * still be edited, asked when the debounce timer fires. Every scope but
     * "allFiles" needs it to be open still. Under "activeFile" it need not have
     * the focus still, because that scope means the file the user was in when
     * the compiler reported the error.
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
        // The diagnostics listener awaits openTextDocument before calling in,
        // so a continuation can resume after teardown. Arming a timer here
        // would put back exactly what dispose() just cancelled.
        if (this.disposed) {
            return;
        }

        // Key the debounce state by the full URI, never by the basename: UEFN
        // projects routinely hold same-named files in different module folders
        // (Weapons/utils.verse and UI/utils.verse), and a shared key makes one
        // file's diagnostics cancel or block the other's timer, silently
        // dropping an auto-import. The basename stays as the log label only.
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
            // importNow can start its pass while this timer is armed.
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
     * Adds the imports that a document's current diagnostics ask for, without
     * the debounce delay. For an explicit request: it also runs while automatic
     * imports are off or snoozed, and it leaves the reporting to the caller.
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
        // The position a diagnostic was reported at, kept beside the
        // statement it asked for. Placement needs it to tell an existing
        // import that failed to resolve from one that merely looks as
        // though it could (ImportDocumentEditor.isDiagnosed), and this
        // loop is the last place it exists.
        //
        // Both go through one function so the set and the map cannot
        // disagree about which statements were added: a statement in
        // the set with no position is placed as though no diagnostic
        // asked for it, which is the reading this signal exists to
        // correct.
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
                // Under the quickfix strategy, and for a name of several owners,
                // nothing is imported here: ImportCodeActionProvider offers the
                // options instead.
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

        // Teardown can land between the timer firing and here, because
        // extracting suggestions is awaited. clearTimeout in dispose()
        // cannot cancel a callback that has already started, so the
        // edit is the point that has to re-check.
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

    /**
     * Picks the one suggestion to import from several. An unrecognized strategy
     * takes the first, so a mistyped setting still imports something rather
     * than nothing.
     */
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
     * Cancels every armed debounce timer so none can fire after deactivation,
     * and refuses any further work.
     *
     * The delay is user-configurable, so a timer armed by the last keystroke
     * before a reload would otherwise apply an edit to a document belonging to
     * a torn-down extension. A callback that has already started cannot be
     * cancelled, which is why `disposed` is re-checked before the edit.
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
