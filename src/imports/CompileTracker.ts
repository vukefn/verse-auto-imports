import * as vscode from "vscode";
import { isVerseFile, PROJECT_FILES, VERSE_FILES } from "./verseFiles";

/** Epic's file that every project compiles against. The server publishes its warnings after each compile. */
const COMPILE_MARKER = "Verse.digest.verse";

/** Added to the time that a compile takes, to see whether another one follows it. */
const NEXT_COMPILE_MARGIN_MS = 2_000;

/** What a compile is taken to last until one is measured. */
const UNMEASURED_COMPILE_MS = 30_000;

const POLL_INTERVAL_MS = 100;

/** A compile that the server runs. */
interface Run {
    /** When it can have started at the earliest. */
    since: number;
    /** False for one that is only expected after another one, because the server can have put its changes in that one. */
    isCertain: boolean;
}

/**
 * Knows whether the language server has compiled the last change of any Verse
 * file, because a change in one file can change what a name means in another.
 *
 * Until then the server answers at once, from the text before the change. It
 * runs one compile at a time, and what arrives meanwhile goes in the next one.
 * So a change is in the first compile that ends after it only when none was
 * running, and otherwise in the second one.
 */
export class CompileTracker implements vscode.Disposable {
    /** How many changes there were. A lookup is of one state when it is the same before and after it. */
    changeCount = 0;

    /** At its start, the server compiles the project. When it already has a result, it can still be in another compile. */
    private run: Run | undefined = { since: Date.now(), isCertain: !vscode.languages.getDiagnostics().some(([uri]) => isCompileMarker(uri)) };
    /** Whether something arrived during the run, so that another one follows it. */
    private isAnotherDue = vscode.workspace.textDocuments.filter(({ uri }) => isVerseFile(uri)).length > 1;
    /** How many compiles have to end before one contains the last change. */
    private compilesLeft = 0;
    /** Whether the last compile stopped at a syntax error. The server does not show the end of the ones after it that stop too. */
    private hasSyntaxError = false;
    /** What the last compile took, at most. */
    private durationMs = UNMEASURED_COMPILE_MS;
    /** Whether the server has to load the project again, which takes longer than the compiles before it. */
    private isLoadDue = false;
    private readonly subscriptions: vscode.Disposable[];

    constructor() {
        const onOpenOrClose = ({ uri }: vscode.TextDocument): void => {
            if (isVerseFile(uri)) this.recordTrigger();
        };
        const verseFiles = vscode.workspace.createFileSystemWatcher(VERSE_FILES);
        const projectFiles = vscode.workspace.createFileSystemWatcher(PROJECT_FILES);
        this.subscriptions = [
            verseFiles,
            projectFiles,
            vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
                if (contentChanges.length > 0 && isVerseFile(document.uri)) this.recordChange();
            }),
            vscode.workspace.onDidOpenTextDocument(onOpenOrClose),
            vscode.workspace.onDidCloseTextDocument(onOpenOrClose),
            verseFiles.onDidCreate(() => this.recordChange()),
            verseFiles.onDidDelete(() => this.recordChange()),
            // The server compiles, but with the text that it had. A save comes here too.
            verseFiles.onDidChange(() => this.recordTrigger()),
            projectFiles.onDidCreate(() => this.recordProjectChange()),
            projectFiles.onDidChange(() => this.recordProjectChange()),
            vscode.languages.onDidChangeDiagnostics(({ uris }) => {
                const marker = uris.find(isCompileMarker);
                if (!marker) return;
                if (vscode.languages.getDiagnostics(marker).length > 0) {
                    this.recordCompile();
                } else {
                    this.recordSyntaxError();
                }
            }),
        ];
    }

    /** Whether the answers of the server describe the last change. True when nothing changed yet. */
    isCurrent(): boolean {
        return this.compilesLeft === 0 || !this.isRunning();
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

    private isRunning(): boolean {
        if (!this.run) return false;
        const expectedMs = this.isLoadDue ? Math.max(this.durationMs, UNMEASURED_COMPILE_MS) : this.durationMs;
        return this.run.isCertain || Date.now() - this.run.since < expectedMs + NEXT_COMPILE_MARGIN_MS;
    }

    /** Records what makes the server compile, but changes no meaning. */
    private recordTrigger(): void {
        if (this.run && this.isRunning()) {
            // After a syntax error with nothing due, the server was idle until now.
            if (this.hasSyntaxError && !this.isAnotherDue) this.run.since = Date.now();
            this.isAnotherDue = true;
            // Also when the expected compile does not run, one starts now.
            this.run.isCertain = true;
            return;
        }
        this.run = { since: Date.now(), isCertain: true };
        this.isAnotherDue = false;
        this.isLoadDue = false;
        this.compilesLeft = 0;
    }

    private recordChange(): void {
        const compilesLeft = this.isRunning() ? 2 : 1;
        this.recordTrigger();
        this.compilesLeft = compilesLeft;
        this.changeCount++;
    }

    private recordProjectChange(): void {
        this.recordChange();
        this.isLoadDue = true;
    }

    private recordCompile(): void {
        const now = Date.now();
        if (this.run) {
            // The compile can have started later, so the time is an upper limit.
            // After a syntax error it can be minutes, and the last one is nearer.
            const elapsed = now - this.run.since;
            this.durationMs = this.hasSyntaxError ? Math.min(this.durationMs, elapsed) : elapsed;
        }
        this.run = this.isAnotherDue ? { since: now, isCertain: false } : undefined;
        this.isAnotherDue = false;
        this.hasSyntaxError = false;
        this.compilesLeft = Math.max(0, this.compilesLeft - 1);
        if (this.compilesLeft === 0) this.isLoadDue = false;
    }

    /** The compile ended without a result, so only a later one can contain the last change. */
    private recordSyntaxError(): void {
        this.hasSyntaxError = true;
        if (this.run) this.run = { since: Date.now(), isCertain: true };
    }
}

function isCompileMarker(uri: vscode.Uri): boolean {
    return uri.fsPath.split(/[\\/]/).pop() === COMPILE_MARKER;
}
