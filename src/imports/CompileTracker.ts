import * as vscode from "vscode";

/** Epic's file that every project compiles against. The server publishes its warnings after each compile. */
const COMPILE_MARKER = "Verse.digest.verse";

/** How long after the opening or closing of a file the compile that it starts can still be running. */
const OPENED_COMPILE_MS = 10_000;

/** Added to the time that the last compile took, to see whether another one follows it. */
const NEXT_COMPILE_MARGIN_MS = 2_000;

const POLL_INTERVAL_MS = 100;

/** The last edit of a Verse file, and the compiles that ended after it. */
interface LastEdit {
    /** Whether no compile could be running at the edit, so that the first one to end contains it. */
    wasIdle: boolean;
    /** When the compile that comes next can have started at the earliest. */
    waitingSince: number;
    compiles: number;
    lastCompile: number;
    lastDurationMs: number;
}

/**
 * Knows whether the language server has compiled the last edit of any Verse
 * file, because an edit in one file can change what a name means in another.
 *
 * Until then the server answers at once, from the text before the edit. A
 * compile that ends can still have started before the last edit, so it is proof
 * only when none could be running at the edit, or when no other one follows it.
 */
export class CompileTracker implements vscode.Disposable {
    private lastEdit: LastEdit | undefined;
    private lastCompile: number | undefined;
    private lastOpenOrClose = -Infinity;
    private readonly subscriptions: vscode.Disposable[];

    constructor() {
        const recordOpenOrClose = ({ uri }: vscode.TextDocument): void => {
            if (isVerseFile(uri)) this.lastOpenOrClose = Date.now();
        };
        this.subscriptions = [
            vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
                if (contentChanges.length > 0 && isVerseFile(document.uri)) this.recordEdit();
            }),
            vscode.workspace.onDidOpenTextDocument(recordOpenOrClose),
            vscode.workspace.onDidCloseTextDocument(recordOpenOrClose),
            vscode.languages.onDidChangeDiagnostics(({ uris }) => {
                if (uris.some(marksCompile)) this.recordCompile();
            }),
        ];
    }

    /** Whether the answers of the server describe the text of now. True when nothing was edited yet. */
    isCurrent(): boolean {
        if (!this.lastEdit) return true;
        const { wasIdle, compiles, lastCompile, lastDurationMs } = this.lastEdit;
        if (compiles === 0) return false;
        return wasIdle || compiles > 1 || Date.now() - lastCompile >= lastDurationMs + NEXT_COMPILE_MARGIN_MS;
    }

    /** Waits until `isCurrent`, for `timeoutMs` at most, and returns whether it is. */
    async whenCurrent(timeoutMs: number): Promise<boolean> {
        const end = Date.now() + timeoutMs;
        while (!this.isCurrent() && Date.now() < end) {
            await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
        }
        return this.isCurrent();
    }

    dispose(): void {
        this.subscriptions.forEach((subscription) => subscription.dispose());
    }

    private recordEdit(): void {
        const now = Date.now();
        // Before the first compile that ends, the one of the start can be running.
        const isIdle = this.lastCompile !== undefined && (this.lastCompile > this.lastOpenOrClose || now - this.lastOpenOrClose > OPENED_COMPILE_MS) && this.isCurrent();
        const waitingSince = !this.lastEdit || this.isCurrent() ? now : this.lastEdit.waitingSince;
        this.lastEdit = { wasIdle: isIdle, waitingSince, compiles: 0, lastCompile: 0, lastDurationMs: 0 };
    }

    private recordCompile(): void {
        const now = Date.now();
        this.lastCompile = now;
        if (!this.lastEdit) return;
        this.lastEdit.compiles++;
        this.lastEdit.lastDurationMs = now - this.lastEdit.waitingSince;
        this.lastEdit.lastCompile = this.lastEdit.waitingSince = now;
    }
}

function isVerseFile(uri: vscode.Uri): boolean {
    return uri.scheme === "file" && uri.fsPath.endsWith(".verse");
}

/** A syntax error publishes the file too, but empty and without a compile. */
function marksCompile(uri: vscode.Uri): boolean {
    return uri.fsPath.split(/[\\/]/).pop() === COMPILE_MARKER && vscode.languages.getDiagnostics(uri).length > 0;
}
