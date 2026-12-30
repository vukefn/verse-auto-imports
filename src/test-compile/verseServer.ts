import { spawn } from "child_process";
import * as path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from "vscode-jsonrpc/node";
import { VerseProject } from "./verseProject";

const LSP_ERROR_SEVERITY = 1;

/** A position in a file, as LSP and VS Code count it: from zero. */
export interface FilePosition {
    line: number;
    character: number;
}

/** One error of the compiler. */
export interface CompileError {
    /** The file, relative to the project's `Content` folder, with forward slashes. */
    file: string;
    code: number | string | undefined;
    message: string;
    range: { start: FilePosition; end: FilePosition };
}

/** A definition as the server names it, e.g. `(/vukefn@fortnite.com/MyGame/ShopUI:)shop_panel`. */
export interface VerseSymbol {
    name: string;
    /** As LSP counts it, from one. */
    kind: number;
}

/** What happened to a file on the disk, as LSP counts it. */
export enum FileEvent {
    Made = 1,
    Changed = 2,
    Deleted = 3,
}

interface PublishedDiagnostics {
    uri: string;
    diagnostics: (Omit<CompileError, "file"> & { severity?: number })[];
}

/** A running language server. Every file is named by its path relative to the `Content` folder. */
export interface VerseServer {
    open(file: string, text: string): Promise<void>;
    change(file: string, text: string): Promise<void>;
    /** Reports what happened to a file or folder on the disk, as Epic's extension does. */
    fileEvent(fsPath: string, event: FileEvent): Promise<void>;
    /** The text of the hover at `position`, or null when there is none. */
    hover(file: string, position: FilePosition): Promise<string | null>;
    /** The definitions whose names contain `name`. The server does not answer before it has compiled the project. */
    symbols(name: string): Promise<VerseSymbol[]>;
}

/**
 * Runs Epic's language server on `project` for as long as `use` takes. Rejects
 * when the server does not start or ends early.
 *
 * @param files The files whose errors `onErrors` gets. It is called with every
 *   error of one file, each time the server publishes them.
 * @param onWarnedDigest Called with the path of each file outside the project
 *   that the server publishes with diagnostics, as it does with Epic's digests
 *   after a compile.
 */
export async function withVerseServer<T>(
    serverPath: string,
    { contentFolder, workspaceFolders }: VerseProject,
    files: readonly string[],
    onErrors: (file: string, errors: CompileError[]) => void,
    use: (server: VerseServer) => Promise<T>,
    onWarnedDigest?: (digestPath: string) => void,
): Promise<T> {
    const contentUri = comparableUri(pathToFileURL(contentFolder).href) + "/";
    const fileOf = new Map(files.map((file) => [contentUri + comparableUri(encodeURI(file)), file]));
    const uriOf = (file: string): string => pathToFileURL(path.join(contentFolder, file)).href;

    const server = spawn(serverPath, [], { stdio: ["pipe", "pipe", "ignore"] });
    const connection = createMessageConnection(new StreamMessageReader(server.stdout), new StreamMessageWriter(server.stdin));
    const closed = new Promise<void>((resolve) => server.once("close", () => resolve()));
    const failed = new Promise<never>((_, reject) => {
        server.once("error", reject);
        server.once("exit", (code) => reject(new Error(`The Verse language server ended early, with code ${code}`)));
    });

    connection.onNotification("textDocument/publishDiagnostics", ({ uri, diagnostics }: PublishedDiagnostics) => {
        const file = fileOf.get(comparableUri(uri));
        if (file !== undefined) {
            onErrors(
                file,
                diagnostics.filter(({ severity }) => severity === LSP_ERROR_SEVERITY).map(({ code, message, range }) => ({ file, code, message, range })),
            );
        } else if (diagnostics.length > 0) {
            onWarnedDigest?.(fileURLToPath(uri));
        }
    });
    // The server asks to register its capabilities and waits for an answer.
    connection.onRequest(() => null);
    connection.listen();

    const run = async (): Promise<T> => {
        await connection.sendRequest("initialize", {
            processId: process.pid,
            rootUri: workspaceFolders[0].uri,
            capabilities: { textDocument: { publishDiagnostics: {}, hover: { contentFormat: ["markdown", "plaintext"] } }, workspace: { workspaceFolders: true } },
            workspaceFolders,
        });
        await connection.sendNotification("initialized", {});

        let version = 0;
        return use({
            open: (file, text) => connection.sendNotification("textDocument/didOpen", { textDocument: { uri: uriOf(file), languageId: "verse", version: ++version, text } }),
            change: (file, text) => connection.sendNotification("textDocument/didChange", { textDocument: { uri: uriOf(file), version: ++version }, contentChanges: [{ text }] }),
            fileEvent: (fsPath, type) => connection.sendNotification("workspace/didChangeWatchedFiles", { changes: [{ uri: pathToFileURL(fsPath).href, type }] }),
            hover: async (file, position) => {
                const hover = await connection.sendRequest<{ contents: string | { value: string } } | null>("textDocument/hover", { textDocument: { uri: uriOf(file) }, position });
                return hover && (typeof hover.contents === "string" ? hover.contents : hover.contents.value);
            },
            symbols: async (name) => (await connection.sendRequest<VerseSymbol[] | null>("workspace/symbol", { query: name })) ?? [],
        });
    };

    try {
        return await Promise.race([run(), failed]);
    } finally {
        connection.dispose();
        // A server that never started has no process to wait for.
        if (server.pid !== undefined) {
            server.kill();
            await closed;
        }
    }
}

/** `uri` in one spelling: the server and Node differ in the drive's case and in escaping its colon. */
function comparableUri(uri: string): string {
    return uri.replace(/%3a/gi, ":").toLowerCase();
}
