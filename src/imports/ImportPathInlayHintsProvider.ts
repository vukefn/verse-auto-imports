import * as vscode from "vscode";
import { readSetting } from "../utils";
import { ImportPathConverter, OfferedConversion } from "./ImportPathConverter";
import { pathConversionCommand, pathConversionHover } from "./pathConversionCommand";

/** How long the hover text waits for the new path. VS Code shows nothing until then. */
const PREVIEW_TIMEOUT_MS = 1_500;

/** What a hint was made for, because VS Code gives only the hint itself back when the pointer is over it. */
interface HintSource {
    document: vscode.TextDocument;
    conversion: OfferedConversion;
    command: vscode.Command;
}

/** The path conversion of an import as an inlay hint after it, on the line of the cursor or on every import. */
export class ImportPathInlayHintsProvider implements vscode.InlayHintsProvider, vscode.Disposable {
    private readonly changed = new vscode.EventEmitter<void>();
    readonly onDidChangeInlayHints: vscode.Event<void> = this.changed.event;

    private readonly sources = new WeakMap<vscode.InlayHint, HintSource>();
    private readonly disposables: vscode.Disposable[];

    /** The line of the active editor that has the hint, while hints follow the cursor. */
    private hintedLine: number | undefined;

    constructor(private readonly importPathConverter: ImportPathConverter) {
        this.disposables = [
            this.changed,
            vscode.workspace.onDidChangeConfiguration((event) => {
                if (event.affectsConfiguration("verseAutoImports.pathConversion")) this.changed.fire();
            }),
            vscode.window.onDidChangeActiveTextEditor(() => {
                if (followsCursor()) this.changed.fire();
            }),
            vscode.window.onDidChangeTextEditorSelection(({ textEditor }) => {
                if (textEditor === vscode.window.activeTextEditor && textEditor.document.languageId === "verse" && followsCursor()) this.followCursor(textEditor);
            }),
        ];
    }

    dispose(): void {
        this.disposables.forEach((disposable) => disposable.dispose());
    }

    /** Asks for new hints only when the cursor leaves or can reach an import, because each request can scan the file. */
    private followCursor({ document, selection }: vscode.TextEditor): void {
        const { line } = selection.active;
        if (line === this.hintedLine) return;
        if (this.hintedLine !== undefined || document.lineAt(line).text.includes("using")) this.changed.fire();
    }

    provideInlayHints(document: vscode.TextDocument, range: vscode.Range): vscode.InlayHint[] {
        if (!readSetting("pathConversion.enableInlayHints", true, document.uri)) {
            return [];
        }

        const conversions = followsCursor() ? this.conversionAtCursor(document) : this.importPathConverter.offeredConversions(document);
        return conversions.filter(({ line }) => line >= range.start.line && line <= range.end.line).map((conversion) => this.hintFor(document, conversion));
    }

    /** The conversion on the line of the cursor. None for a document that is not in the active editor. */
    private conversionAtCursor(document: vscode.TextDocument): OfferedConversion[] {
        const editor = vscode.window.activeTextEditor;
        if (editor?.document.uri.toString() !== document.uri.toString()) return [];

        const conversion = this.importPathConverter.offeredConversionAt(document, editor.selection.active.line);
        this.hintedLine = conversion?.line;
        return conversion ? [conversion] : [];
    }

    /**
     * Adds the new path to the hover text. Without a path it rejects: VS Code then
     * shows the link alone, and asks again at the next hover. It never asks again
     * for a hint that was returned.
     */
    async resolveInlayHint(hint: vscode.InlayHint, token: vscode.CancellationToken): Promise<vscode.InlayHint> {
        const source = this.sources.get(hint);
        if (source) {
            const path = await this.importPathConverter.previewPath(source.document, source.conversion, PREVIEW_TIMEOUT_MS, token);
            if (path === undefined) throw new vscode.CancellationError();
            hint.tooltip = pathConversionHover(source.command, path);
        }
        return hint;
    }

    private hintFor(document: vscode.TextDocument, conversion: OfferedConversion): vscode.InlayHint {
        const command = pathConversionCommand(document, conversion);
        const label = new vscode.InlayHintLabelPart(command.title);
        label.command = command;

        const lineEnd = document.lineAt(conversion.line).text.trimEnd().length;
        const hint = new vscode.InlayHint(new vscode.Position(conversion.line, lineEnd), [label]);
        hint.paddingLeft = true;
        hint.tooltip = pathConversionHover(command);
        this.sources.set(hint, { document, conversion, command });
        return hint;
    }
}

function followsCursor(): boolean {
    return readSetting<string>("pathConversion.inlayHintVisibility", "currentLine") !== "always";
}
