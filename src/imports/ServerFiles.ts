import * as path from "path";
import * as vscode from "vscode";
import { logger } from "../utils";
import { isVerseFile, PROJECT_FILES, VERSE_FILES } from "./verseFiles";

/**
 * Knows whether the language server has read the Verse files as they are on the
 * disk. A compile is no sign of it, because some changes never reach the server:
 *
 * - It reads a new file only in a folder that it already knows, which is one
 *   with a Verse file at any depth.
 * - It sees nothing of a renamed folder, and goes on to give the old path.
 * - It keeps the text that it has of a closed file, whether the file changed on
 *   the disk or was closed without saving, until an edit in the editor.
 *
 * It reads everything again when a project file changes.
 */
export class ServerFiles implements vscode.Disposable {
    /** The files that the server knows, by URI, with the text that it has. Undefined when the file could not be read. */
    private readonly serverTexts = new Map<string, string | undefined>();
    /** The folders that the server knows. One stays known when its last file goes. */
    private readonly folders = new Set<string>();
    /** The files of which the server has another text than the disk. */
    private readonly outdated = new Set<string>();
    /** The events are handled one by one, because most of them need the disk. */
    private work: Promise<void> = Promise.resolve();
    private readonly subscriptions: vscode.Disposable[];

    constructor() {
        const verseFiles = vscode.workspace.createFileSystemWatcher(VERSE_FILES);
        const projectFiles = vscode.workspace.createFileSystemWatcher(PROJECT_FILES);
        const reload = () => this.enqueue(() => this.load());
        this.subscriptions = [
            verseFiles,
            projectFiles,
            projectFiles.onDidCreate(reload),
            projectFiles.onDidChange(reload),
            verseFiles.onDidCreate((uri) => this.recordNewFile(uri)),
            verseFiles.onDidChange((uri) => this.recordNewText(uri)),
            verseFiles.onDidDelete((uri) => this.enqueue(async () => this.forget(uri))),
            vscode.workspace.onDidChangeTextDocument(({ document: { uri }, contentChanges }) => {
                if (contentChanges.length > 0) this.enqueue(async () => void this.outdated.delete(uri.toString()));
            }),
            // The server does not take over the text of a file that only opens, and
            // the event of a change on the disk can still be on its way.
            vscode.workspace.onDidOpenTextDocument(({ uri }) => {
                if (isSource(uri)) this.enqueue(() => this.compareWithDisk(uri));
            }),
            vscode.workspace.onDidCloseTextDocument((document) => {
                if (isSource(document.uri)) this.recordClosing(document.uri, withPlainLineEnds(document.getText()));
            }),
        ];
        reload();
    }

    /** Whether the server has read every Verse file of the workspace as it is now. */
    async areRead(): Promise<boolean> {
        const present = new Set((await findSources()).map(String));
        // After the listing, because a file can change during it.
        let handled: Promise<void>;
        do {
            handled = this.work;
            await handled;
        } while (handled !== this.work);
        return this.outdated.size === 0 && present.size === this.serverTexts.size && [...present].every((file) => this.serverTexts.has(file));
    }

    dispose(): void {
        this.subscriptions.forEach((subscription) => subscription.dispose());
    }

    private enqueue(step: () => Promise<void>): void {
        this.work = this.work.then(step).catch((error) => logger.debug("ServerFiles", `Could not follow a file event: ${error}`));
    }

    private async load(): Promise<void> {
        const sources = await findSources();
        const texts = await Promise.all(sources.map(readText));
        [this.serverTexts, this.folders, this.outdated].forEach((known) => known.clear());
        vscode.workspace.workspaceFolders?.forEach(({ uri }) => this.folders.add(uri.fsPath));
        sources.forEach((uri, i) => {
            this.serverTexts.set(uri.toString(), texts[i]);
            for (let folder = folderOf(uri); !this.folders.has(folder); folder = path.dirname(folder)) this.folders.add(folder);
        });
    }

    private forget(uri: vscode.Uri): void {
        const file = uri.toString();
        this.serverTexts.delete(file);
        this.outdated.delete(file);
    }

    private recordNewFile(uri: vscode.Uri): void {
        if (!isSource(uri)) return;
        const file = uri.toString();
        this.enqueue(async () => {
            if (!this.serverTexts.has(file) && this.folders.has(folderOf(uri))) this.serverTexts.set(file, await readText(uri));
        });
        this.recordNewText(uri);
    }

    private recordNewText(uri: vscode.Uri): void {
        // The editor sends the server its own text of an open file.
        const isOpen = vscode.workspace.textDocuments.some((document) => document.uri.toString() === uri.toString());
        if (isSource(uri) && !isOpen) this.enqueue(() => this.compareWithDisk(uri));
    }

    private recordClosing(uri: vscode.Uri, text: string): void {
        this.enqueue(async () => {
            const file = uri.toString();
            // The server still has another text of an outdated file than the editor had.
            if (this.outdated.has(file)) return;
            if (this.serverTexts.has(file)) this.serverTexts.set(file, text);
            await this.compareWithDisk(uri);
        });
    }

    private async compareWithDisk(uri: vscode.Uri): Promise<void> {
        const file = uri.toString();
        // One that the server does not know stays unknown, also when it was open.
        if (!this.serverTexts.has(file)) return;
        const textOnDisk = await readText(uri);
        // A file that is gone has a deletion event of its own.
        if (textOnDisk === undefined) return;
        if (this.serverTexts.get(file) === textOnDisk) {
            this.outdated.delete(file);
        } else {
            this.outdated.add(file);
        }
    }
}

/** Whether a file is one that the user writes. UEFN writes the digests again at each build, which must not count as a change. */
function isSource(uri: vscode.Uri): boolean {
    return isVerseFile(uri) && !uri.fsPath.endsWith(".digest.verse");
}

/** The Verse files of the workspace, also those that the settings hide, because the server reads them too. */
async function findSources(): Promise<vscode.Uri[]> {
    return (await vscode.workspace.findFiles(VERSE_FILES, null)).filter(isSource);
}

function folderOf(uri: vscode.Uri): string {
    return path.dirname(uri.fsPath);
}

async function readText(uri: vscode.Uri): Promise<string | undefined> {
    try {
        return withPlainLineEnds(new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)));
    } catch {
        return undefined;
    }
}

/** The editor gives a file one kind of line end, also when the disk has two. */
function withPlainLineEnds(text: string): string {
    return text.replace(/\r\n?/g, "\n");
}
