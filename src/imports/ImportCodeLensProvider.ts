import * as vscode from "vscode";
import { logger, settingsFor } from "../utils";
import { ImportPathConverter } from "./ImportPathConverter";
import { scanConvertibleImports } from "./ImportScanner";
import { LINE_SPLIT } from "./lineClassification";

/**
 * The path-conversion lenses on a document's import lines, and the hover state that
 * decides whether they are shown. The state is per document, because one provider
 * serves every open file.
 */
export class ImportCodeLensProvider implements vscode.CodeLensProvider {
    private readonly _onDidChangeCodeLenses = new vscode.EventEmitter<void>();
    public readonly onDidChangeCodeLenses: vscode.Event<void> = this._onDidChangeCodeLenses.event;

    /** The pending hide timer per document; an entry exists only while one is armed. */
    private readonly hideTimers = new Map<string, NodeJS.Timeout>();
    private readonly isHoveringImport = new Map<string, boolean>();
    private readonly disposables: vscode.Disposable[] = [];

    constructor(private readonly importPathConverter: ImportPathConverter) {
        // Kept, because a listener that stays registered after deactivation would
        // call into a dead provider at every keystroke.
        this.disposables.push(
            vscode.workspace.onDidChangeConfiguration((e) => {
                if (e.affectsConfiguration("verseAutoImports.pathConversion")) {
                    this._onDidChangeCodeLenses.fire();
                }
            }),

            vscode.workspace.onDidChangeTextDocument((e) => {
                if (e.document.languageId === "verse" && this.isHoveringImport.get(e.document.uri.toString())) {
                    this._onDidChangeCodeLenses.fire();
                }
            }),
        );
    }

    private getHideDelay(): number {
        const config = settingsFor();
        return config.get<number>("pathConversion.codeLensHideDelay", 1000);
    }

    private getVisibilityMode(): "hover" | "always" {
        const config = settingsFor();
        return config.get<"hover" | "always">("pathConversion.codeLensVisibility", "hover");
    }

    /**
     * Shows the lenses for a document at once, or hides them after the hide delay.
     * Does nothing in "always" mode.
     *
     * @param lineNumber The hovered line. Only its presence is read, which says
     * that the hover is on an import.
     */
    setHoverState(documentUri: string, hovering: boolean, lineNumber?: number): void {
        if (this.getVisibilityMode() === "always") {
            return;
        }

        if (hovering && lineNumber !== undefined) {
            this.clearPendingHide(documentUri);

            this.isHoveringImport.set(documentUri, true);
            this._onDidChangeCodeLenses.fire();
        } else if (!hovering) {
            this.clearPendingHide(documentUri);

            const hideDelay = this.getHideDelay();
            const timeout = setTimeout(() => {
                this.isHoveringImport.set(documentUri, false);
                this.hideTimers.delete(documentUri);
                this._onDidChangeCodeLenses.fire();
            }, hideDelay);

            // In the map in every case, or neither clearPendingHide nor dispose can
            // clear it.
            this.hideTimers.set(documentUri, timeout);
        }
    }

    private clearPendingHide(documentUri: string): void {
        const pendingHide = this.hideTimers.get(documentUri);

        if (pendingHide) {
            clearTimeout(pendingHide);
            this.hideTimers.delete(documentUri);
        }
    }

    /** Holds the lenses open across a conversion, which can take longer than the hide delay. */
    keepHoverStateActive(documentUri: string): void {
        this.clearPendingHide(documentUri);

        this.isHoveringImport.set(documentUri, true);

        this._onDidChangeCodeLenses.fire();
    }

    /**
     * The conversion lenses for a document, with a "for all" lens beside each when
     * more than one import can go that way. A built-in module has no relative form
     * and gets no lens.
     */
    async provideCodeLenses(document: vscode.TextDocument, _token: vscode.CancellationToken): Promise<vscode.CodeLens[]> {
        const codeLenses: vscode.CodeLens[] = [];

        const config = settingsFor(document.uri);
        const showCodeLens = config.get<boolean>("pathConversion.enableCodeLens", true);

        if (!showCodeLens) {
            return codeLenses;
        }

        const visibilityMode = this.getVisibilityMode();
        const documentUri = document.uri.toString();

        if (visibilityMode === "hover") {
            const isHovering = this.isHoveringImport.get(documentUri);
            if (!isHovering) {
                return codeLenses;
            }
        }

        const text = document.getText();
        const lines = text.split(LINE_SPLIT);

        // From the shared scanner, so that a lens stands on exactly the lines a
        // conversion would act on.
        const convertibleImports = scanConvertibleImports(lines);

        const hasMultipleFullPathImports =
            convertibleImports.filter(({ statement }) => this.importPathConverter.isFullPathImport(statement) && !this.importPathConverter.isBuiltinModule(statement)).length > 1;
        const hasMultipleRelativeImports = convertibleImports.filter(({ statement }) => !this.importPathConverter.isFullPathImport(statement)).length > 1;

        for (const { statement: trimmedLine, line: i } of convertibleImports) {
            const range = new vscode.Range(new vscode.Position(i, 0), new vscode.Position(i, lines[i].length));

            if (this.importPathConverter.isFullPathImport(trimmedLine)) {
                if (!this.importPathConverter.isBuiltinModule(trimmedLine)) {
                    const moduleName = this.importPathConverter.extractModuleName(trimmedLine);

                    if (moduleName) {
                        const convertToRelativeLens = new vscode.CodeLens(range, {
                            title: `$(arrow-both)  Use relative path`,
                            tooltip: `Use relative path for '${moduleName}'`,
                            command: "verseAutoImports.convertToRelativePath",
                            arguments: [document, trimmedLine, i],
                        });
                        codeLenses.push(convertToRelativeLens);

                        if (hasMultipleFullPathImports) {
                            const convertAllRelativeLens = new vscode.CodeLens(range, {
                                title: `$(arrow-swap)  Use relative paths for all`,
                                tooltip: "Use relative paths for all imports in this file",
                                command: "verseAutoImports.convertAllToRelativePath",
                                arguments: [document],
                            });
                            codeLenses.push(convertAllRelativeLens);
                        }
                    }
                }
            } else {
                const moduleName = this.importPathConverter.extractModuleName(trimmedLine);

                if (moduleName) {
                    const convertSingleLens = new vscode.CodeLens(range, {
                        title: `$(arrow-both)  Use absolute path`,
                        tooltip: `Use absolute path for '${moduleName}'`,
                        command: "verseAutoImports.convertToFullPath",
                        arguments: [document, trimmedLine, i],
                    });
                    codeLenses.push(convertSingleLens);

                    if (hasMultipleRelativeImports) {
                        const convertAllLens = new vscode.CodeLens(range, {
                            title: `$(arrow-swap)  Use absolute paths for all`,
                            tooltip: "Use absolute paths for all imports in this file",
                            command: "verseAutoImports.convertAllToFullPath",
                            arguments: [document],
                        });
                        codeLenses.push(convertAllLens);
                    }
                }
            }
        }

        logger.debug("ImportCodeLensProvider", `Provided ${codeLenses.length} CodeLens items for ${document.fileName}`);
        return codeLenses;
    }

    resolveCodeLens(codeLens: vscode.CodeLens, _token: vscode.CancellationToken): vscode.ProviderResult<vscode.CodeLens> {
        return codeLens;
    }

    refresh(): void {
        this._onDidChangeCodeLenses.fire();
    }

    /**
     * Re-queries the lenses of a document that a conversion has just edited. The
     * hover state is set first, because the pointer can still be over the import.
     */
    forceRefreshAfterConversion(documentUri: string): void {
        this.isHoveringImport.set(documentUri, true);

        this._onDidChangeCodeLenses.fire();
    }

    /**
     * Releases the listeners, the event emitter and every pending timer, which
     * would otherwise fire into a disposed emitter.
     */
    dispose(): void {
        for (const disposable of this.disposables) {
            disposable.dispose();
        }
        this.disposables.length = 0;

        for (const timeout of this.hideTimers.values()) {
            clearTimeout(timeout);
        }
        this.hideTimers.clear();
        this.isHoveringImport.clear();

        this._onDidChangeCodeLenses.dispose();
    }
}
