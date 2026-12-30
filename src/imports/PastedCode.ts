import { randomUUID } from "crypto";
import * as vscode from "vscode";
import { logger } from "../utils";
import { ImportSuggestion } from "../types";
import { namesSameImportedModule } from "./importPaths";
import { ScannedImport, scanModuleImports } from "./ImportScanner";
import { LINE_SPLIT } from "./lineClassification";
import { LOOKUP_LIMIT_MS } from "./SymbolLookup";

/** Marks the copied text on the clipboard. Its value is the id of the copy. */
export const COPY_MIME_TYPE = "application/vnd.verse-auto-imports.copy";

/** The part of the paste API that this file uses. The types of the oldest supported VS Code do not have it. */
interface PasteProvider {
    prepareDocumentPaste(document: vscode.TextDocument, ranges: readonly vscode.Range[], dataTransfer: vscode.DataTransfer): void;
    provideDocumentPasteEdits(document: vscode.TextDocument, ranges: readonly vscode.Range[], dataTransfer: vscode.DataTransfer, context: unknown, token: vscode.CancellationToken): Promise<undefined>;
}

interface PasteLanguages {
    registerDocumentPasteEditProvider?(
        selector: vscode.DocumentSelector,
        provider: PasteProvider,
        metadata: { providedPasteEditKinds: readonly never[]; copyMimeTypes: readonly string[]; pasteMimeTypes: readonly string[] },
    ): vscode.Disposable;
}

interface Copy {
    id: string;
    /** The absolute paths that the source file imported at the time of the copy. */
    absoluteImports: string[];
    /** The modules that the relative imports mean, or undefined when one of them is not certain. Never rejects. */
    relativeImports: Promise<string[] | undefined>;
}

/** Pasted text in a document, in offsets, and the copy that it came from. */
interface PastedRegion {
    start: number;
    end: number;
    copy: Copy;
}

type ContentChange = Pick<vscode.TextDocumentContentChangeEvent, "rangeOffset" | "rangeLength" | "text">;

/**
 * The parts of a span of text that an edit left as they were, at their new
 * offsets. Text that the edit wrote is in none of them, also inside the span.
 */
export function spansAfter<T extends { start: number; end: number }>(span: T, { rangeOffset, rangeLength, text }: ContentChange): T[] {
    const changeEnd = rangeOffset + rangeLength;
    const shift = text.length - rangeLength;
    return [
        { ...span, end: Math.min(span.end, rangeOffset) },
        { ...span, start: Math.max(span.start, changeEnd) + shift, end: span.end + shift },
    ].filter(({ start, end }) => start < end);
}

/**
 * Remembers which text of a document was pasted from another Verse file, and
 * which modules that file imports, to settle a name that several modules define.
 * It never edits a document.
 */
export class PastedCode implements vscode.Disposable, PasteProvider {
    private lastCopy: Copy | undefined;
    /** The lookup that still runs, so that a repeated copy does not start a second one. */
    private runningLookup: { key: string; result: Promise<string[] | undefined> } | undefined;
    /** The paste that VS Code is about to write, by document. */
    private readonly expectedPastes = new Map<string, { text: string; copy: Copy }>();
    private readonly regions = new Map<string, PastedRegion[]>();
    private readonly subscriptions: vscode.Disposable[];
    private readonly resolvedLate = new vscode.EventEmitter<vscode.Uri>();
    /** Fires for a document whose suggestions can be different now, because the lookup of the source file's imports ended after they were given. */
    readonly onDidResolveLate = this.resolvedLate.event;

    /** @param resolveRelativeImports The absolute paths of the relative ones of a document's imports, or undefined when one of them is not certain. */
    constructor(private readonly resolveRelativeImports: (document: vscode.TextDocument, imports: readonly ScannedImport[]) => Promise<string[] | undefined>) {
        this.subscriptions = [
            this.resolvedLate,
            vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => this.followChanges(document.uri.toString(), contentChanges)),
            vscode.workspace.onDidCloseTextDocument(({ uri }) => {
                this.expectedPastes.delete(uri.toString());
                this.regions.delete(uri.toString());
            }),
        ];
        this.register();
    }

    private register(): void {
        const languages = vscode.languages as PasteLanguages;
        if (typeof languages.registerDocumentPasteEditProvider !== "function") {
            return;
        }
        // Before 1.97 the function can exist as a proposed API, which throws for
        // an extension from the Marketplace.
        try {
            const metadata = { providedPasteEditKinds: [], copyMimeTypes: [COPY_MIME_TYPE], pasteMimeTypes: [COPY_MIME_TYPE] };
            this.subscriptions.push(languages.registerDocumentPasteEditProvider({ language: "verse" }, this, metadata));
        } catch (error) {
            logger.debug("PastedCode", `This version of VS Code has no paste API: ${error}`);
        }
    }

    prepareDocumentPaste(document: vscode.TextDocument, _ranges: readonly vscode.Range[], dataTransfer: vscode.DataTransfer): void {
        const imports = scanModuleImports(document.getText().split(LINE_SPLIT));
        if (imports.length === 0) {
            return;
        }
        // Asked now, because the source file can be cut or closed before the paste.
        const relativeImports = this.lookUpRelativeImports(document, imports);
        this.lastCopy = { id: randomUUID(), absoluteImports: imports.map(({ path }) => path).filter((path) => path.startsWith("/")), relativeImports };
        dataTransfer.set(COPY_MIME_TYPE, new vscode.DataTransferItem(this.lastCopy.id));
    }

    /** Always undefined, so that VS Code pastes the text as it does without this provider. */
    async provideDocumentPasteEdits(
        document: vscode.TextDocument,
        _ranges: readonly vscode.Range[],
        dataTransfer: vscode.DataTransfer,
        _context: unknown,
        token: vscode.CancellationToken,
    ): Promise<undefined> {
        const [id, text] = await Promise.all([COPY_MIME_TYPE, "text/plain"].map((type) => dataTransfer.get(type)?.asString()));
        const copy = this.lastCopy;
        if (copy && id === copy.id && text && !token.isCancellationRequested) {
            this.expectedPastes.set(document.uri.toString(), { text: withoutSpace(text), copy });
        }
        return undefined;
    }

    private lookUpRelativeImports(document: vscode.TextDocument, imports: readonly ScannedImport[]): Promise<string[] | undefined> {
        const key = JSON.stringify([document.uri.toString(), document.version, imports.map(({ startLine, path }) => [startLine, path])]);
        if (this.runningLookup?.key === key) {
            return this.runningLookup.result;
        }
        const lookup = { key, result: this.resolveOrUndefined(document, imports) };
        this.runningLookup = lookup;
        void lookup.result.then(() => {
            if (this.runningLookup === lookup) {
                this.runningLookup = undefined;
            }
        });
        return lookup.result;
    }

    private async resolveOrUndefined(document: vscode.TextDocument, imports: readonly ScannedImport[]): Promise<string[] | undefined> {
        try {
            return await this.resolveRelativeImports(document, imports);
        } catch (error) {
            logger.debug("PastedCode", `Could not resolve the relative imports of the copied code: ${error}`);
            return undefined;
        }
    }

    private followChanges(key: string, changes: readonly ContentChange[]): void {
        if (changes.length === 0) {
            return;
        }
        // Only the next edit can be the paste. Another text means that the user
        // cancelled it.
        const expected = this.expectedPastes.get(key);
        this.expectedPastes.delete(key);
        const isPaste = expected !== undefined && isWrittenBy(changes, expected.text);

        // The changes of one event are listed from the bottom up, so each one can
        // be read as if it came after those before it.
        let regions = this.regions.get(key) ?? [];
        for (const change of changes) {
            regions = regions.flatMap((region) => spansAfter(region, change));
            if (isPaste) {
                regions.push({ start: change.rangeOffset, end: change.rangeOffset + change.text.length, copy: expected.copy });
            }
        }
        if (regions.length > 0) {
            this.regions.set(key, regions);
        } else {
            this.regions.delete(key);
        }
    }

    /**
     * The suggestions for the name between two offsets, with `isFromPasteSource`
     * on the one whose module the source file of the pasted code imports.
     * Unchanged when the name is not all pasted text, when that file imports none
     * or several of the modules, when one of the modules is not known, and when a
     * configured mapping decides.
     */
    async markSourceModule(suggestions: ImportSuggestion[], uri: vscode.Uri, name: { start: number; end: number }): Promise<ImportSuggestion[]> {
        if (suggestions.length < 2 || suggestions.some(({ isConfigured, absolutePath }) => isConfigured || absolutePath === undefined)) {
            return suggestions;
        }
        // The last one, because a paste inside pasted code is the newer one.
        const region = this.regions
            .get(uri.toString())
            ?.filter(({ start, end }) => start <= name.start && name.end <= end)
            .pop();
        if (!region) {
            return suggestions;
        }
        const modules = await this.modulesOf(region.copy, uri);
        const matches = suggestions.filter(({ absolutePath }) => modules?.some((module) => namesSameImportedModule(module, absolutePath!)));
        if (matches.length !== 1) {
            return suggestions;
        }
        logger.debug("PastedCode", `The source of the pasted code imports ${matches[0].absolutePath}`);
        return suggestions.map((suggestion) => (suggestion === matches[0] ? { ...suggestion, isFromPasteSource: true } : suggestion));
    }

    /** All the modules that the source file imports, or undefined while one of them is not known. */
    private async modulesOf(copy: Copy, target: vscode.Uri): Promise<string[] | undefined> {
        const result = await withinLimit(copy.relativeImports.then((relativeImports) => ({ relativeImports })));
        if (result === undefined) {
            void copy.relativeImports.then((relativeImports) => {
                if (relativeImports !== undefined) {
                    this.resolvedLate.fire(target);
                }
            });
        }
        return result?.relativeImports && [...copy.absoluteImports, ...result.relativeImports];
    }

    dispose(): void {
        this.subscriptions.forEach((subscription) => subscription.dispose());
        this.expectedPastes.clear();
        this.regions.clear();
        this.lastCopy = undefined;
    }
}

/**
 * Whether the changes write all of the copied text: each of them, or together,
 * because VS Code can give one line of the text to each cursor.
 */
function isWrittenBy(changes: readonly ContentChange[], copied: string): boolean {
    const texts = changes.map(({ text }) => withoutSpace(text));
    return copied !== "" && (texts.every((text) => text === copied) || texts.reverse().join("") === copied);
}

/** VS Code can change the indentation and the line endings of the text that it pastes. */
function withoutSpace(text: string): string {
    return text.replace(/\s+/g, "");
}

/** The compiler can take much longer than this to resolve relative imports, and quick fixes must not wait for it. */
async function withinLimit<T>(request: Promise<T>): Promise<T | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), LOOKUP_LIMIT_MS);
    });
    try {
        return await Promise.race([request, limit]);
    } finally {
        clearTimeout(timer);
    }
}
