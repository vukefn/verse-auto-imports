import * as vscode from "vscode";

/** Diagnostics that come sooner after an edit are not from its compile: the server waits longer before it starts one. */
const EARLIEST_RESULT_MS = 300;

/** Added to the time that the last compile took, to see whether another one follows it. */
const NEXT_COMPILE_MARGIN_MS = 2_000;

const POLL_INTERVAL_MS = 100;

/** What is known of the compiles of one document since its last edit. */
interface CompileState {
    /** Whether the server had compiled every edit before the last one. */
    wasCurrent: boolean;
    lastEdit: number;
    /** When the compile that is running, or comes next, can have started at the earliest. */
    waitingSince: number;
    results: number;
    lastResult: number;
    lastDurationMs: number;
}

/**
 * Knows whether the language server has compiled the last edit of a document.
 *
 * Until then the server answers at once, from the text before the edit. It
 * publishes the diagnostics of a document after each compile, also when there
 * are none, and VS Code reports each time. Such a result can still belong to a
 * compile that started before the last edit, so one is proof only when no
 * earlier edit was waiting, or when no other result follows it.
 */
export class CompileTracker implements vscode.Disposable {
    private readonly states = new Map<string, CompileState>();
    private readonly subscriptions: vscode.Disposable[];

    constructor() {
        this.subscriptions = [
            vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
                if (contentChanges.length > 0 && document.uri.fsPath.endsWith(".verse")) this.recordEdit(document.uri.toString());
            }),
            vscode.languages.onDidChangeDiagnostics(({ uris }) => uris.forEach((uri) => this.recordResult(uri.toString()))),
            vscode.workspace.onDidCloseTextDocument(({ uri }) => this.states.delete(uri.toString())),
        ];
    }

    /** Whether answers about the document describe its text of now. True for one without an edit since it was opened. */
    isCurrent(uri: vscode.Uri): boolean {
        const state = this.states.get(uri.toString());
        return !state || isCompiled(state);
    }

    /** Waits until `isCurrent`, for `timeoutMs` at most, and returns whether it is. */
    async whenCurrent(uri: vscode.Uri, timeoutMs: number): Promise<boolean> {
        const end = Date.now() + timeoutMs;
        while (!this.isCurrent(uri) && Date.now() < end) {
            await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
        }
        return this.isCurrent(uri);
    }

    dispose(): void {
        this.subscriptions.forEach((subscription) => subscription.dispose());
    }

    private recordEdit(key: string): void {
        const now = Date.now();
        const state = this.states.get(key);
        const wasCurrent = !state || isCompiled(state);
        this.states.set(key, {
            wasCurrent,
            lastEdit: now,
            waitingSince: wasCurrent ? now : state!.waitingSince,
            results: 0,
            lastResult: 0,
            lastDurationMs: 0,
        });
    }

    private recordResult(key: string): void {
        const now = Date.now();
        const state = this.states.get(key);
        if (!state || now - state.lastEdit < EARLIEST_RESULT_MS) return;
        state.results++;
        state.lastDurationMs = now - state.waitingSince;
        state.lastResult = state.waitingSince = now;
    }
}

function isCompiled({ wasCurrent, results, lastResult, lastDurationMs }: CompileState): boolean {
    if (results === 0) return false;
    return wasCurrent || results > 1 || Date.now() - lastResult >= lastDurationMs + NEXT_COMPILE_MARGIN_MS;
}
