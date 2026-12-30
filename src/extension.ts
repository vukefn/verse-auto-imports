import * as vscode from "vscode";
import { logger, collectEnvironment, formatHostSummary, readSessionState, settingsFor, explicitSetting } from "./utils";
import { DiagnosticsHandler } from "./diagnostics";
import { ImportHandler, ImportPathConverter, ImportCodeActionProvider, ImportOrganizeCodeActionProvider, ImportCodeLensProvider, ImportFormatter, isAskingCompiler } from "./imports";
import { CommandsHandler, CommandsDependencies } from "./commands";
import { StatusBarHandler } from "./ui";
import { ProjectPathHandler } from "./project";
import { ModuleVisibilityCodeActionProvider, ModuleVisibilityWriter } from "./visibility";

/** Where earlier versions kept a copy of the project's declarations. Nothing reads it now. */
const REMOVED_STORAGE_KEYS = ["projectPathTree", "projectPathTreeMeta"];

/**
 * The debounce delay in milliseconds. An explicit value of the deprecated
 * diagnosticDelay setting counts when autoImportDebounceDelay has none. Its
 * registered default does not.
 */
function getConfiguredDebounceDelay(config: vscode.WorkspaceConfiguration): number {
    const explicitDelay = explicitSetting(config, "general.autoImportDebounceDelay");
    if (explicitDelay !== undefined) {
        return explicitDelay;
    }
    const explicitLegacyDelay = explicitSetting(config, "general.diagnosticDelay");
    if (explicitLegacyDelay !== undefined) {
        return explicitLegacyDelay;
    }
    return config.get<number>("general.autoImportDebounceDelay", 3000);
}

/** Registers every handler, provider, watcher, command and listener on the extension context. */
export function activate(context: vscode.ExtensionContext) {
    logger.initialize(context);

    // First in the log, so that an exported one names its build. The settings go to
    // DEBUG, because they belong in the export and not in the channel the user
    // reads.
    const environment = collectEnvironment(context);
    const sessionState = readSessionState();
    logger.setEnvironment(environment);
    logger.info("Extension", `Verse Auto Imports ${environment.extensionVersion} is now active (${formatHostSummary(environment, sessionState)})`);
    logger.debug("Extension", "Settings at activation", sessionState.settings);

    const config = settingsFor();

    logger.debug("Extension", "Creating handlers");
    const projectPathHandler = new ProjectPathHandler();
    const importHandler = new ImportHandler();
    const statusBarHandler = new StatusBarHandler();
    const importPathConverter = new ImportPathConverter(projectPathHandler);
    context.subscriptions.push(importPathConverter);
    const diagnosticsHandler = new DiagnosticsHandler(importHandler, (uri) => statusBarHandler.isSnoozeActive() || !DiagnosticsHandler.isStillEditable(uri));
    const importCodeLensProvider = new ImportCodeLensProvider(importPathConverter);
    const moduleVisibilityWriter = new ModuleVisibilityWriter(projectPathHandler);

    const commandsDeps: CommandsDependencies = {
        importHandler,
        diagnosticsHandler,
        statusBarHandler,
        importPathConverter,
        importCodeLensProvider,
        moduleVisibilityWriter,
    };
    const commandsHandler = new CommandsHandler(commandsDeps);

    for (const key of REMOVED_STORAGE_KEYS) {
        if (context.workspaceState.get(key) !== undefined) {
            void context.workspaceState.update(key, undefined);
        }
    }

    const delayMs = getConfiguredDebounceDelay(config);
    diagnosticsHandler.setDelay(delayMs);
    logger.info("Extension", `Initial debounce delay set to ${delayMs}ms`);

    // registerCodeLensProvider disposes only the registration, so the provider
    // itself is pushed too.
    context.subscriptions.push(
        vscode.languages.registerCodeActionsProvider({ language: "verse" }, new ImportCodeActionProvider(importHandler), {
            providedCodeActionKinds: ImportCodeActionProvider.providedCodeActionKinds,
        }),
        vscode.languages.registerCodeActionsProvider({ language: "verse" }, new ModuleVisibilityCodeActionProvider(), {
            providedCodeActionKinds: ModuleVisibilityCodeActionProvider.providedCodeActionKinds,
        }),
        // The metadata is also what makes VS Code call this provider for
        // Shift+Alt+O and editor.codeActionsOnSave.
        vscode.languages.registerCodeActionsProvider({ language: "verse" }, new ImportOrganizeCodeActionProvider(), {
            providedCodeActionKinds: ImportOrganizeCodeActionProvider.providedCodeActionKinds,
        }),
        vscode.languages.registerCodeLensProvider({ language: "verse" }, importCodeLensProvider),
        importCodeLensProvider,
    );

    // Cancels any armed debounce timer on deactivation, so a pending
    // auto-import cannot edit a document after the extension is torn down.
    context.subscriptions.push(diagnosticsHandler);

    context.subscriptions.push(projectPathHandler.setupFileWatcher());

    commandsHandler.registerAll(context);

    // Only here to show and hide the CodeLens. It always returns null.
    context.subscriptions.push(
        vscode.languages.registerHoverProvider(
            { language: "verse" },
            {
                provideHover(document, position) {
                    // A conversion asks for hovers itself, and must not hide the lenses it runs from.
                    if (isAskingCompiler()) {
                        return null;
                    }

                    const config = settingsFor(document.uri);
                    if (!config.get<boolean>("pathConversion.enableCodeLens", true)) {
                        return null;
                    }

                    const line = document.lineAt(position.line);
                    const text = line.text.trim();
                    const nextLineText = position.line + 1 < document.lineCount ? document.lineAt(position.line + 1).text : undefined;

                    if (ImportFormatter.isModuleImport(text, nextLineText)) {
                        importCodeLensProvider.setHoverState(document.uri.toString(), true, position.line);
                    } else {
                        importCodeLensProvider.setHoverState(document.uri.toString(), false);
                    }
                    return null;
                },
            },
        ),
    );

    context.subscriptions.push(statusBarHandler);

    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration("verseAutoImports.general.diagnosticDelay") || event.affectsConfiguration("verseAutoImports.general.autoImportDebounceDelay")) {
                const newConfig = settingsFor();
                const finalDelay = getConfiguredDebounceDelay(newConfig);
                diagnosticsHandler.setDelay(finalDelay);
                logger.info("Extension", `Debounce delay updated to ${finalDelay}ms`);
            }
        }),
    );

    // *During* the save and not after it, when an edit would make the tab dirty
    // again. VS Code applies the edits of waitUntil before it writes the file.
    context.subscriptions.push(
        vscode.workspace.onWillSaveTextDocument((event) => {
            if (event.document.languageId !== "verse") {
                return;
            }
            // waitUntil works only while the listener is on the stack, so nothing
            // is awaited. An error here would block the save.
            try {
                const edits = importHandler.computeEmptyLinesAfterImportsEdits(event.document);
                if (edits.length > 0) {
                    event.waitUntil(Promise.resolve(edits));
                }
            } catch (error) {
                logger.error("Extension", `Error computing import spacing on save: ${error}`, error);
            }
        }),
    );

    // The scope and the visibility come from one moment, because the loop awaits.
    // The debounce callback reads the settings again.
    const scheduleImports = async (uris: readonly vscode.Uri[], scope: string, visibility: { openUris: readonly string[]; activeUri?: string }): Promise<void> => {
        for (const uri of uris) {
            if (!DiagnosticsHandler.shouldProcessUri(uri)) {
                continue;
            }
            // Before openTextDocument, which already brings the file into the
            // workspace.
            if (!DiagnosticsHandler.isUriInScope(uri, scope, visibility)) {
                logger.trace("Extension", `Skipping ${uri.toString()}: outside the ${scope} auto-import scope`);
                continue;
            }
            // The setting can differ between the folders of a workspace.
            if (!settingsFor(uri).get<boolean>("general.autoImport", true)) {
                continue;
            }
            try {
                const document = await vscode.workspace.openTextDocument(uri);
                // Asked per file, so that a snooze that starts in the loop counts
                // at once. The debounce callback checks it again.
                if (document.languageId === "verse" && !statusBarHandler.isSnoozeActive()) {
                    await diagnosticsHandler.handle(document);
                }
            } catch (error) {
                logger.error("Extension", `Error opening document ${uri.toString()}`, error);
            }
        }
    };
    // For files that auto-import starts to cover after their diagnostics arrived. The
    // compiler need not report them again: VS Code sends no open event for a
    // document that is already loaded.
    const importReported = async (uris: readonly vscode.Uri[], scope: string): Promise<void> => {
        const reported = uris.filter((uri) => vscode.languages.getDiagnostics(uri).length > 0);
        await scheduleImports(reported, scope, DiagnosticsHandler.openFiles());
    };
    const readScope = () => settingsFor().get<string>("general.autoImportScope", "openFiles");
    const reportedUris = () => vscode.languages.getDiagnostics().map(([uri]) => uri);
    let lastScope = readScope();

    context.subscriptions.push(
        vscode.languages.onDidChangeDiagnostics(async (e) => {
            // Collected only when the scope needs it, because this listener runs on
            // every compile.
            const scope = readScope();
            const visibility = DiagnosticsHandler.scopeRestrictsDocuments(scope) ? DiagnosticsHandler.openFiles() : { openUris: [] };
            await scheduleImports(e.uris, scope, visibility);
        }),
        vscode.window.tabGroups.onDidChangeTabs(async ({ opened }) => {
            const scope = readScope();
            if (DiagnosticsHandler.scopeRestrictsDocuments(scope) && scope !== "activeFile") {
                await importReported(
                    opened.flatMap((tab) => DiagnosticsHandler.tabUris(tab)),
                    scope,
                );
            }
        }),
        // A tab opens before it becomes the active one, so under "activeFile"
        // the tab event comes too early.
        vscode.window.onDidChangeActiveTextEditor(async (editor) => {
            const scope = readScope();
            if (editor && scope === "activeFile") {
                await importReported([editor.document.uri], scope);
            }
        }),
        statusBarHandler.onDidEndSnooze(() => importReported(reportedUris(), readScope())),
        vscode.workspace.onDidChangeConfiguration(async (event) => {
            if (!event.affectsConfiguration("verseAutoImports.general")) {
                return;
            }
            const previousScope = lastScope;
            const scope = (lastScope = readScope());
            const visibility = DiagnosticsHandler.openFiles();
            // Only the files that the change can add, so that a setting that
            // goes off or a narrower scope starts no import elsewhere.
            const added = reportedUris().filter((uri) => event.affectsConfiguration("verseAutoImports.general.autoImport", uri) || !DiagnosticsHandler.isUriInScope(uri, previousScope, visibility));
            await importReported(added, scope);
        }),
    );

    logger.info("Extension", "Verse Auto Imports extension activated successfully");
}

/** Only logs. The disposables on the extension context do the teardown. */
export function deactivate() {
    logger.info("Extension", "Verse Auto Imports extension deactivated");
}
