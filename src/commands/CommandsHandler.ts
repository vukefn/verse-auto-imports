import * as path from "path";
import * as vscode from "vscode";
import { logger, activeResource, readSetting, writeSetting } from "../utils";
import { DiagnosticsHandler, importCount } from "../diagnostics";
import { ConversionReport, DeclinedConversion, EditFailure, editFailureReason, ImportConversionResult, ImportHandler, ImportPathConverter, readUnchanged } from "../imports";
import { SNOOZE_MINUTES, StatusBarHandler } from "../ui";
import { ModuleVisibilityRequest, ModuleVisibilityWriter } from "../visibility";
import { DiagnosticPosition, QualifiedNameReplacement } from "../types";

/** The collaborators the commands act on, wired once during activation. */
export interface CommandsDependencies {
    importHandler: ImportHandler;
    diagnosticsHandler: DiagnosticsHandler;
    statusBarHandler: StatusBarHandler;
    importPathConverter: ImportPathConverter;
    moduleVisibilityWriter: ModuleVisibilityWriter;
}

/** A command id paired with the method that runs it. */
type CommandEntry = [string, (...args: any[]) => any];

/** The body of every command the extension registers, and the one place they are registered. */
export class CommandsHandler {
    private static readonly STATUS_MESSAGE_DURATION_MS = 3000;

    constructor(private readonly deps: CommandsDependencies) {}

    /**
     * Registers every command against the extension context, which disposes them on
     * deactivation. An id that a user can run must also be in package.json under
     * `contributes.commands`. Leave out one that only a quick fix runs, because
     * neither the Command Palette nor a keyboard shortcut passes its arguments.
     */
    registerAll(context: vscode.ExtensionContext): void {
        // The test host counts as development too. The manifest shows the
        // maintainers' commands in the Command Palette while this key is set.
        const isDevelopment = context.extensionMode !== vscode.ExtensionMode.Production;
        void vscode.commands.executeCommand("setContext", "verseAutoImports.isDevelopment", isDevelopment);

        const commands: CommandEntry[] = [
            ...this.importCommands(),
            ...this.menuCommands(),
            ...this.toggleCommands(),
            ...this.snoozeCommands(),
            ...this.debugCommands(isDevelopment),
            ...this.pathConversionCommands(),
            ...this.moduleVisibilityCommands(),
        ];

        for (const [commandId, handler] of commands) {
            context.subscriptions.push(vscode.commands.registerCommand(commandId, handler));
        }
    }

    private importCommands(): CommandEntry[] {
        return [
            ["verseAutoImports.addSingleImport", this.addSingleImport.bind(this)],
            ["verseAutoImports.moveImportUp", this.moveImportUp.bind(this)],
            ["verseAutoImports.replaceWithQualifiedName", this.replaceWithQualifiedName.bind(this)],
            ["verseAutoImports.addMissingImportsInProject", this.addMissingImportsInProject.bind(this)],
            ["verseAutoImports.optimizeImports", this.optimizeImports.bind(this)],
            ["verseAutoImports.organizeImportsInDocument", this.organizeImportsInDocument.bind(this)],
        ];
    }

    private moduleVisibilityCommands(): CommandEntry[] {
        return [["verseAutoImports.makeModulePublic", this.makeModulePublic.bind(this)]];
    }

    /**
     * Declares the module an import could not reach `<public>`, so the import
     * compiles.
     *
     * @param sourceUri the document the diagnostic was reported on, which picks the
     * workspace folder. The writer has a fallback without it.
     */
    async makeModulePublic(request: ModuleVisibilityRequest, sourceUri?: vscode.Uri): Promise<void> {
        logger.info("CommandsHandler", `Make module public command triggered for ${request.targetPath}`);
        await this.deps.moduleVisibilityWriter.makeModulePublic(request, sourceUri);
    }

    /**
     * Adds one import statement to a document.
     *
     * @param diagnosticPosition The start position of the diagnostic behind this
     * import. Without it the written order alone decides the place.
     * @param moduleChain The module of the file whose body the import goes into,
     * see ModuleImport. Absent for the top of the file.
     */
    async addSingleImport(document: vscode.TextDocument, importStatement: string, diagnosticPosition?: DiagnosticPosition, moduleChain?: string[]): Promise<void> {
        const written = moduleChain
            ? await this.deps.importHandler.addImportToModule(document, { importStatement, moduleChain })
            : await this.deps.importHandler.addImportsToDocument(document, [importStatement], diagnosticPosition === undefined ? undefined : new Map([[importStatement, [diagnosticPosition]]]));

        if (typeof written !== "number") {
            logger.warn("CommandsHandler", `Failed to add import: ${importStatement}: ${written}`);
            vscode.window.showWarningMessage(`Could not add import: ${importStatement}. ${editFailureReason(written)}`);
            return;
        }

        vscode.window.setStatusBarMessage(`${written > 0 ? "Added import" : "Already imported"}: ${importStatement}`, CommandsHandler.STATUS_MESSAGE_DURATION_MS);
    }

    /**
     * Moves an import of a document directly above the import that needs it.
     *
     * @param diagnosticPosition The start position of the diagnostic on the
     *   import that needs it.
     */
    async moveImportUp(document: vscode.TextDocument, importStatement: string, diagnosticPosition: DiagnosticPosition): Promise<void> {
        const outcome = await this.deps.importHandler.moveImportUp(document, importStatement, diagnosticPosition);

        if (outcome !== "applied") {
            logger.warn("CommandsHandler", `Failed to move import: ${importStatement}: ${outcome}`);
            vscode.window.showWarningMessage(`Could not move import: ${importStatement}. ${editFailureReason(outcome)}`);
            return;
        }

        vscode.window.setStatusBarMessage(`Moved import up: ${importStatement}`, CommandsHandler.STATUS_MESSAGE_DURATION_MS);
    }

    /** Replaces an ambiguous identifier of a document with the qualified name that the user picked. */
    async replaceWithQualifiedName(document: vscode.TextDocument, replacement: QualifiedNameReplacement): Promise<void> {
        const { identifier, qualifiedName } = replacement;
        if (!(await this.deps.importHandler.replaceWithQualifiedName(document, replacement))) {
            logger.warn("CommandsHandler", `Failed to replace ${identifier} with ${qualifiedName}`);
            vscode.window.showWarningMessage(`Could not replace ${identifier} with ${qualifiedName}. The document may have changed or be read-only.`);
            return;
        }

        vscode.window.setStatusBarMessage(`Replaced ${identifier} with ${qualifiedName}`, CommandsHandler.STATUS_MESSAGE_DURATION_MS);
    }

    /**
     * Runs the automatic import pass one time over every Verse file the
     * compiler reports a problem in, whatever `general.autoImportScope` says.
     *
     * The changed files stay unsaved: many of them were not open, and the
     * unsaved tab is where the user reviews the change.
     */
    async addMissingImportsInProject(): Promise<void> {
        const uris = vscode.languages
            .getDiagnostics()
            .filter(([uri, diagnostics]) => diagnostics.length > 0 && DiagnosticsHandler.shouldProcessUri(uri))
            .map(([uri]) => uri);
        logger.info("CommandsHandler", `Adding missing imports in ${uris.length} file(s)`);

        let importsAdded = 0;
        let filesChanged = 0;
        let needsChoice = false;
        const failedFiles = new Map<EditFailure, string[]>();

        await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: "Adding missing imports..." }, async () => {
            for (const uri of uris) {
                let document: vscode.TextDocument;
                try {
                    document = await vscode.workspace.openTextDocument(uri);
                } catch (error) {
                    // The compiler can still report a file that was deleted,
                    // and there is nothing in it for the user to fix.
                    logger.warn("CommandsHandler", `Skipping ${uri.toString()}, which could not be opened: ${error}`);
                    continue;
                }

                let failure: EditFailure | undefined;
                try {
                    const result = await this.deps.diagnosticsHandler.importNow(document);
                    failure = result.failed?.reason;
                    needsChoice ||= result.needsChoice;
                    if (result.written > 0) {
                        importsAdded += result.written;
                        filesChanged++;
                    }
                } catch (error) {
                    logger.error("CommandsHandler", `Error adding missing imports to ${uri.toString()}`, error);
                    failure = "rejected";
                }

                if (failure) {
                    failedFiles.set(failure, [...(failedFiles.get(failure) ?? []), path.basename(uri.fsPath)]);
                }
            }
        });

        for (const [failure, names] of failedFiles) {
            const target = names.length === 1 ? names[0] : `${names.length} files`;
            vscode.window.showWarningMessage(`Could not add imports to ${target}. ${editFailureReason(failure)}`);
        }

        const outcomes: string[] = [];
        if (importsAdded > 0) {
            outcomes.push(`Added ${importCount(importsAdded)} to ${filesChanged === 1 ? "1 file" : `${filesChanged} files`}`);
        }
        if (needsChoice) {
            outcomes.push("Multiple import options available - use quick fixes (Ctrl+.)");
        }
        if (outcomes.length === 0 && failedFiles.size === 0) {
            outcomes.push("No imports added");
        }
        if (outcomes.length > 0) {
            vscode.window.setStatusBarMessage(outcomes.join(". "), CommandsHandler.STATUS_MESSAGE_DURATION_MS);
        }
    }

    /** The Verse document of the active editor, or undefined after the warning that fits. */
    private activeVerseDocument(noFileWarning: string, otherLanguageWarning: string): vscode.TextDocument | undefined {
        const document = vscode.window.activeTextEditor?.document;
        if (document?.languageId === "verse") return document;

        logger.debug("CommandsHandler", document ? "Active file is not a Verse file" : "No active editor found");
        vscode.window.showWarningMessage(document ? otherLanguageWarning : noFileWarning);
        return undefined;
    }

    /**
     * Rebuilds the active document's import block, with the imports that the
     * compiler reports as missing, and saves it.
     */
    async optimizeImports(): Promise<void> {
        logger.info("CommandsHandler", "Optimizing imports command triggered");

        const document = this.activeVerseDocument("Please open a file to optimize imports", "Optimize imports only works with Verse files");
        if (!document) return;

        try {
            // A save after a rejected edit would look like a success.
            // organizeImportsInDocument has already told the user why.
            if (!(await this.organizeImportsInDocument(document))) {
                return;
            }

            await document.save();

            logger.info("CommandsHandler", "Successfully optimized imports");
            vscode.window.setStatusBarMessage("Imports optimized successfully", CommandsHandler.STATUS_MESSAGE_DURATION_MS);
        } catch (error) {
            logger.error("CommandsHandler", "Error optimizing imports", error);
            vscode.window.showErrorMessage(`Failed to optimize imports: ${error}`);
        }
    }

    /**
     * Rebuilds one document's import block, with the imports that the compiler
     * reports as missing. True when the document is organized afterwards, also when
     * it needed no change.
     *
     * It must not save, because `editor.codeActionsOnSave` runs it during a save.
     * It reports its own failures, because VS Code, which calls it for the source
     * action, ignores both the result and an error.
     */
    async organizeImportsInDocument(document: vscode.TextDocument): Promise<boolean> {
        try {
            // The current diagnostics and not the ones that wait for the debounce,
            // so the command does not race it.
            const { paths, diagnosticPositionsByPath, moduleImports } = await readUnchanged(document, () =>
                this.deps.importHandler.extractImportsFromDiagnostics(vscode.languages.getDiagnostics(document.uri), document),
            );
            logger.debug("CommandsHandler", `Found ${paths.length + moduleImports.length} missing import(s) in current diagnostics`);

            // In one rewrite, so that the document is never between two states. The
            // positions tell the organizer which pinned import needs an added one
            // above it.
            const outcome = await this.deps.importHandler.organizeImports(document, paths, diagnosticPositionsByPath);

            if (outcome !== "applied") {
                logger.warn("CommandsHandler", `Import organization was not applied to the document: ${outcome}`);
                vscode.window.showWarningMessage(`Could not optimize imports. ${editFailureReason(outcome)}`);
                return false;
            }

            let isComplete = true;
            for (const moduleImport of moduleImports) {
                const written = await this.deps.importHandler.addImportToModule(document, moduleImport);
                if (typeof written !== "number") {
                    logger.warn("CommandsHandler", `Failed to add import: ${moduleImport.importStatement}: ${written}`);
                    vscode.window.showWarningMessage(`Could not add import: ${moduleImport.importStatement}. ${editFailureReason(written)}`);
                    isComplete = false;
                }
            }

            return isComplete;
        } catch (error) {
            logger.error("CommandsHandler", "Error optimizing imports", error);
            vscode.window.showErrorMessage(`Failed to optimize imports: ${error}`);
            return false;
        }
    }

    private menuCommands(): CommandEntry[] {
        return [["verseAutoImports.showStatusMenu", this.showStatusMenu.bind(this)]];
    }

    async showStatusMenu(): Promise<void> {
        this.deps.statusBarHandler.showMenu();
    }

    private toggleCommands(): CommandEntry[] {
        return [
            ["verseAutoImports.toggleAutoImport", this.toggleAutoImport.bind(this)],
            ["verseAutoImports.togglePreserveLocations", this.togglePreserveLocations.bind(this)],
            ["verseAutoImports.toggleImportSyntax", this.toggleImportSyntax.bind(this)],
            ["verseAutoImports.togglePathConversionHints", this.togglePathConversionHints.bind(this)],
        ];
    }

    /**
     * Writes the opposite of a setting's current value to the level that already
     * overrides it, then refreshes the status bar. Reports its own failures, so no
     * toggle command rejects.
     *
     * @param toggleFn How to invert a value that is not a boolean.
     */
    private async toggleConfig<T>(configKey: string, toggleFn?: (current: T) => T): Promise<void> {
        try {
            // For the folder the user works in, because a setting can be
            // resource-scoped.
            const resource = activeResource();
            const current = readSetting<T>(configKey, undefined, resource);
            const newValue = toggleFn ? toggleFn(current as T) : !current;
            await writeSetting(configKey, newValue, resource);
            logger.debug("CommandsHandler", `${configKey} toggled to: ${newValue}`);
            this.deps.statusBarHandler.updateDisplay();
        } catch (error) {
            logger.error("CommandsHandler", `Failed to toggle ${configKey}`, error);
            vscode.window.showErrorMessage(`Action failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    async toggleAutoImport(): Promise<void> {
        await this.toggleConfig<boolean>("general.autoImport");
    }

    async togglePreserveLocations(): Promise<void> {
        await this.toggleConfig<boolean>("behavior.preserveImportLocations");
    }

    async toggleImportSyntax(): Promise<void> {
        await this.toggleConfig<string>("behavior.importSyntax", (current) => (current === "curly" ? "dot" : "curly"));
    }

    async togglePathConversionHints(): Promise<void> {
        await this.toggleConfig<boolean>("pathConversion.enableInlayHints");
    }

    private snoozeCommands(): CommandEntry[] {
        return [
            ["verseAutoImports.snoozeAutoImport", this.snoozeAutoImport.bind(this)],
            ["verseAutoImports.cancelSnooze", this.cancelSnooze.bind(this)],
        ];
    }

    async snoozeAutoImport(): Promise<void> {
        this.deps.statusBarHandler.startSnooze(SNOOZE_MINUTES);
    }

    async cancelSnooze(): Promise<void> {
        this.deps.statusBarHandler.cancelSnooze();
    }

    private debugCommands(isDevelopment: boolean): CommandEntry[] {
        const commands: CommandEntry[] = [["verseAutoImports.exportDebugLogs", this.exportDebugLogs.bind(this)]];
        if (isDevelopment) {
            commands.push(["verseAutoImports.captureDiagnosticsCorpus", this.captureDiagnosticsCorpus.bind(this)]);
        }
        return commands;
    }

    async exportDebugLogs(): Promise<void> {
        try {
            const uri = await logger.exportDebugLogs();
            if (uri) {
                const action = await vscode.window.showInformationMessage(`Debug logs exported to ${uri.fsPath}`, "Open File", "Open Folder");
                if (action === "Open File") {
                    await vscode.commands.executeCommand("vscode.open", uri);
                } else if (action === "Open Folder") {
                    await vscode.commands.executeCommand("revealFileInOS", uri);
                }
            }
        } catch (error) {
            logger.error("CommandsHandler", "Failed to export debug logs", error);
            vscode.window.showErrorMessage(`Failed to export debug logs: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /**
     * Writes the current Verse compiler diagnostics of every open document to a
     * JSON file, for the corpus of message formats in test-fixtures/corpus. Its
     * README has the workflow.
     */
    async captureDiagnosticsCorpus(): Promise<void> {
        try {
            interface CapturedDocument {
                file: string;
                diagnostics: Array<{ severity: number; startLine: number; message: string }>;
            }

            const documents: CapturedDocument[] = [];
            for (const [uri, diagnostics] of vscode.languages.getDiagnostics()) {
                if (!uri.path.endsWith(".verse") || diagnostics.length === 0) {
                    continue;
                }
                documents.push({
                    file: uri.toString(),
                    diagnostics: diagnostics.map((diagnostic) => ({
                        severity: diagnostic.severity,
                        startLine: diagnostic.range.start.line,
                        message: diagnostic.message,
                    })),
                });
            }

            if (documents.length === 0) {
                vscode.window.showInformationMessage("No Verse diagnostics to capture");
                return;
            }

            const target = await vscode.window.showSaveDialog({
                filters: { JSON: ["json"] },
                saveLabel: "Save diagnostics capture",
            });
            if (!target) {
                return;
            }

            const payload = { capturedAt: new Date().toISOString(), documents };
            await vscode.workspace.fs.writeFile(target, Buffer.from(JSON.stringify(payload, null, 4) + "\n", "utf8"));

            const action = await vscode.window.showInformationMessage(`Captured diagnostics from ${documents.length} file(s) to ${target.fsPath}`, "Open File");
            if (action === "Open File") {
                await vscode.commands.executeCommand("vscode.open", target);
            }
        } catch (error) {
            logger.error("CommandsHandler", "Failed to capture diagnostics corpus", error);
            vscode.window.showErrorMessage(`Failed to capture diagnostics: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    private pathConversionCommands(): CommandEntry[] {
        return [
            ["verseAutoImports.convertToAbsolutePath", this.convertToAbsolutePath.bind(this)],
            ["verseAutoImports.convertAllToAbsolutePath", this.convertAllToAbsolutePath.bind(this)],
            ["verseAutoImports.convertToRelativePath", this.convertToRelativePath.bind(this)],
            ["verseAutoImports.convertAllToRelativePath", this.convertAllToRelativePath.bind(this)],
        ];
    }

    /**
     * Runs a conversion behind a progress message, or tells the user that Epic's
     * extension is missing and returns undefined.
     */
    private async runConversion(convert: () => Promise<ConversionReport>): Promise<ConversionReport | undefined> {
        if (!this.deps.importPathConverter.isAvailable()) {
            vscode.window.showWarningMessage("Path conversion needs Epic's Verse extension, which is not installed or is disabled.");
            return undefined;
        }
        return vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: "Converting import paths..." }, convert);
    }

    /** Reports the outcome of converting the one import that the user acted on. */
    private reportSingleConversion(pathKind: "absolute" | "relative", { conversions, declined }: ConversionReport): void {
        if (declined.length > 0) {
            this.reportDeclined(declined);
        } else if (conversions.length > 0) {
            this.showStatus(`Using ${pathKind} path: ${conversions[0].convertedImport}`);
        } else {
            this.showStatus(`Import already uses ${pathKind === "absolute" ? "an absolute" : "a relative"} path`);
        }
    }

    /** Reports the outcome of a whole-document conversion, with each kind of result counted apart. */
    private reportConversionTotals(pathKind: "absolute" | "relative", { conversions, unchanged, declined }: ConversionReport): void {
        if (conversions.length === 0 && declined.length === 0) {
            this.showStatus(unchanged === 0 ? "No imports to convert" : `No imports to convert: ${unchanged} already ${pathKind}`);
            return;
        }

        const counts = [`${conversions.length} converted`, `${unchanged} already ${pathKind}`, `${declined.length} not converted`];
        const summary = `Import paths: ${counts.join(", ")}`;
        if (declined.length === 0) {
            this.showStatus(summary);
        } else {
            this.reportDeclined(declined, `${summary}. `);
        }
    }

    /** Names each import that was left as it was, with the reason, and imports that share a reason together. */
    private reportDeclined(declined: readonly DeclinedConversion[], summary = ""): void {
        const importsByReason = new Map<string, string[]>();
        for (const { originalImport, reason } of declined) {
            importsByReason.set(reason, [...(importsByReason.get(reason) ?? []), originalImport]);
        }
        const details = [...importsByReason].map(([reason, imports]) => `Could not convert import${imports.length === 1 ? "" : "s"}: ${imports.join(", ")}. ${reason}`).join(" ");
        logger.warn("CommandsHandler", details);
        vscode.window.showWarningMessage(summary + details);
    }

    private showStatus(message: string): void {
        vscode.window.setStatusBarMessage(message, CommandsHandler.STATUS_MESSAGE_DURATION_MS);
    }

    /**
     * Asks which of several candidate paths to use, and returns undefined when
     * the user dismisses the pick.
     */
    private async selectAmbiguousPath(result: ImportConversionResult): Promise<string | undefined> {
        const items = (result.possiblePaths ?? []).map((path) => ({
            label: path,
            path,
        }));

        let title: string | undefined;
        if (items.length > 1) {
            title = "Multiple locations found";
        } else if (result.doubt) {
            title = result.doubt === "outdated" ? "Path may be out of date" : "Path could not be verified";
        }
        const selected = await vscode.window.showQuickPick(items, { placeHolder: `Select the absolute path for '${result.moduleName}'`, title });

        return selected?.path;
    }

    /**
     * Writes resolved conversions, and returns the report of what the document
     * took. An import whose pick the user dismissed is in none of its counts.
     */
    private async applyConversions(document: vscode.TextDocument, resolved: ConversionReport): Promise<ConversionReport> {
        const report: ConversionReport = { conversions: [], unchanged: resolved.unchanged, declined: [...resolved.declined] };

        // The unambiguous ones first, so a user who dismisses the picks still
        // gets the rest.
        const inOrder = [...resolved.conversions].sort((a, b) => Number(a.isAmbiguous) - Number(b.isAmbiguous));
        for (const conversion of inOrder) {
            const selectedPath = conversion.isAmbiguous ? await this.selectAmbiguousPath(conversion) : undefined;
            if (conversion.isAmbiguous && !selectedPath) continue;

            if (await this.deps.importPathConverter.applyConversion(document, conversion, selectedPath)) {
                report.conversions.push(selectedPath ? { ...conversion, convertedImport: selectedPath } : conversion);
            } else {
                report.declined.push({ originalImport: conversion.originalImport, reason: editFailureReason("rejected") });
            }
        }
        return report;
    }

    /** Converts one import to its absolute path. The document comes as a URI string, because a link in a hover text can carry only JSON. */
    async convertToAbsolutePath(documentUri: string, importStatement: string, lineNumber: number): Promise<void> {
        const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(documentUri));
        const report = await this.convertToAbsolute(document, [{ statement: importStatement, line: lineNumber }]);
        if (report) this.reportSingleConversion("absolute", report);
    }

    private activeDocumentToConvert(): vscode.TextDocument | undefined {
        return this.activeVerseDocument("Please open a file to convert its import paths", "Path conversion only works with Verse files");
    }

    async convertAllToAbsolutePath(): Promise<void> {
        const document = this.activeDocumentToConvert();
        if (!document) return;

        const report = await this.convertToAbsolute(document);
        if (report) this.reportConversionTotals("absolute", report);
    }

    /** The same as convertToAbsolutePath, to the relative path. */
    async convertToRelativePath(documentUri: string, importStatement: string, lineNumber: number): Promise<void> {
        const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(documentUri));
        const report = await this.convertToRelative(document, [{ statement: importStatement, line: lineNumber }]);
        if (report) this.reportSingleConversion("relative", report);
    }

    async convertAllToRelativePath(): Promise<void> {
        const document = this.activeDocumentToConvert();
        if (!document) return;

        const report = await this.convertToRelative(document);
        if (report) this.reportConversionTotals("relative", report);
    }

    /** The outcome, or undefined when there is nothing to report: Epic's extension is missing, or the user dismissed every pick. */
    private async convertToAbsolute(document: vscode.TextDocument, imports?: { statement: string; line: number }[]): Promise<ConversionReport | undefined> {
        return this.deps.importPathConverter.inTurn(document, async () => {
            const resolved = await this.runConversion(() => this.deps.importPathConverter.convertToAbsolutePath(document, imports));
            if (!resolved) return undefined;

            const report = await this.applyConversions(document, resolved);
            const onlyDismissed = resolved.conversions.length > 0 && report.conversions.length === 0 && report.declined.length === 0;
            return onlyDismissed ? undefined : report;
        });
    }

    private async convertToRelative(document: vscode.TextDocument, imports?: { statement: string; line: number }[]): Promise<ConversionReport | undefined> {
        return this.deps.importPathConverter.inTurn(document, () => this.runConversion(() => this.deps.importPathConverter.convertToRelativePath(document, imports)));
    }
}
