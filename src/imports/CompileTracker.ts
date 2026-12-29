import * as vscode from "vscode";

/** Epic's file that every project compiles against. The server publishes its warnings at the end of each compile. */
const COMPILE_MARKER = "Verse.digest.verse";

const POLL_INTERVAL_MS = 100;

/**
 * Waits for the language server to compile the last edit of a Verse file,
 * because until then it answers from the text before the edit.
 *
 * It only saves the user a needless question. The compile that ends can have
 * started before the edit, so its end is no proof that an answer is right.
 */
export class CompileTracker implements vscode.Disposable {
    private isCompileDue = false;
    private readonly subscriptions: vscode.Disposable[];

    constructor() {
        this.subscriptions = [
            vscode.workspace.onDidChangeTextDocument(({ document: { uri }, contentChanges }) => {
                if (contentChanges.length > 0 && uri.scheme === "file" && uri.fsPath.endsWith(".verse")) this.isCompileDue = true;
            }),
            vscode.languages.onDidChangeDiagnostics(({ uris }) => {
                if (uris.some(marksCompile)) this.isCompileDue = false;
            }),
        ];
    }

    /** Resolves at the end of the first compile after the last edit, or after `timeoutMs`. */
    async whenCompiled(timeoutMs: number): Promise<void> {
        const end = Date.now() + timeoutMs;
        while (this.isCompileDue && Date.now() < end) {
            await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
        }
    }

    /** Whether a compile ended after the last edit. */
    isCurrent(): boolean {
        return !this.isCompileDue;
    }

    dispose(): void {
        this.subscriptions.forEach((subscription) => subscription.dispose());
    }
}

/** A syntax error publishes the file too, but empty and without a compile. */
function marksCompile(uri: vscode.Uri): boolean {
    return uri.fsPath.split(/[\\/]/).pop() === COMPILE_MARKER && vscode.languages.getDiagnostics(uri).length > 0;
}
