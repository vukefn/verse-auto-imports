import { spawn } from "child_process";
import * as path from "path";
import { pathToFileURL } from "url";
import { createMessageConnection, MessageConnection, StreamMessageReader, StreamMessageWriter } from "vscode-jsonrpc/node";
import { VerseSources, withVerseProject } from "./verseProject";

/** How long the server may take to compile a project before the run counts as broken. */
const COMPILE_TIMEOUT_MS = 60_000;

/**
 * How long the server must stay silent before its answer counts as complete.
 * It publishes the files of a compile in one burst, a few milliseconds apart.
 */
const SILENCE_MS = 1_000;

const LSP_ERROR_SEVERITY = 1;

/**
 * A file with one certain error, compiled beside the sources. The server
 * publishes nothing for a file without errors, so silence alone cannot tell a
 * clean compile from one that never ran. This file's error can.
 */
const CANARY_FILE = "compile_canary.verse";
const CANARY_TEXT = "CompileCanary:int = NoSuchCanaryValue\n";

/** One error of the compiler, positioned as LSP positions it: from zero. */
export interface CompileError {
    /** The file, relative to the project's `Content` folder, with forward slashes. */
    file: string;
    code: number | string | undefined;
    message: string;
    range: { start: { line: number; character: number }; end: { line: number; character: number } };
}

/** What the server says about a project. */
export interface CompileResult {
    errors: CompileError[];
    /**
     * The server's answers to a workspace symbol search, by the name searched
     * for: each unknown identifier, and each segment of a path that defines one.
     */
    symbols: ReadonlyMap<string, readonly VerseSymbol[]>;
}

/** A definition as the server names it, e.g. `(/vukefn@fortnite.com/MyGame/ShopUI:)shop_panel`. */
export interface VerseSymbol {
    name: string;
}

interface PublishedDiagnostics {
    uri: string;
    diagnostics: (Omit<CompileError, "file"> & { severity?: number })[];
}

/**
 * Compiles `sources` as one Verse project and returns the errors in them, with
 * the symbols that an edit can ask for to fix them.
 *
 * Errors in the digests are left out: Epic's own digests give some, whatever
 * the project holds. Throws when the server ends early or gives no answer, so
 * a compile that did not happen can never read as one without errors.
 */
export async function compileVerse(serverPath: string, sources: VerseSources, assetsDigest = ""): Promise<CompileResult> {
    return withVerseProject({ ...sources, [CANARY_FILE]: CANARY_TEXT }, assetsDigest, async ({ contentFolder, workspaceFolders }) => {
        const contentUri = comparableUri(pathToFileURL(contentFolder).href) + "/";
        const fileOf = new Map([...Object.keys(sources), CANARY_FILE].map((file) => [contentUri + comparableUri(encodeURI(file)), file]));
        const published = new Map<string, CompileError[]>();

        const server = spawn(serverPath, [], { stdio: ["pipe", "pipe", "ignore"] });
        const connection = createMessageConnection(new StreamMessageReader(server.stdout), new StreamMessageWriter(server.stdin));
        const ended = new Promise<void>((resolve) => server.once("close", () => resolve()));
        let timeout: NodeJS.Timeout | undefined;
        let silence: NodeJS.Timeout | undefined;
        let symbols: CompileResult["symbols"];

        try {
            await new Promise<void>((resolve, reject) => {
                timeout = setTimeout(() => reject(new Error(`The Verse language server published no diagnostics for the project in ${COMPILE_TIMEOUT_MS / 1000} s`)), COMPILE_TIMEOUT_MS);
                server.once("error", reject);
                server.once("exit", (code) => reject(new Error(`The Verse language server ended with code ${code} before it published diagnostics`)));

                connection.onNotification("textDocument/publishDiagnostics", ({ uri, diagnostics }: PublishedDiagnostics) => {
                    const file = fileOf.get(comparableUri(uri));
                    if (file !== undefined) {
                        published.set(
                            file,
                            diagnostics.filter(({ severity }) => severity === LSP_ERROR_SEVERITY).map(({ code, message, range }) => ({ file, code, message, range })),
                        );
                    }
                    // Any file will do, not only the canary: a syntax error in
                    // the sources ends the compile before the canary's error.
                    if ([...published.values()].some((errors) => errors.length > 0)) {
                        clearTimeout(silence);
                        silence = setTimeout(resolve, SILENCE_MS);
                    }
                });
                // The server asks to register its capabilities and waits for an answer.
                connection.onRequest(() => null);
                connection.listen();

                connection
                    .sendRequest("initialize", {
                        processId: process.pid,
                        rootUri: workspaceFolders[0].uri,
                        capabilities: { textDocument: { publishDiagnostics: {} }, workspace: { workspaceFolders: true } },
                        workspaceFolders,
                    })
                    .then(async () => {
                        await connection.sendNotification("initialized", {});
                        // Only one file is opened: the server compiles the whole
                        // project again for each one, and reads the others from disk.
                        const file = path.join(contentFolder, CANARY_FILE);
                        await connection.sendNotification("textDocument/didOpen", {
                            textDocument: { uri: pathToFileURL(file).href, languageId: "verse", version: 1, text: CANARY_TEXT },
                        });
                    })
                    .catch(reject);
            });
            published.delete(CANARY_FILE);
            symbols = await searchSymbols(connection, [...published.values()].flat());
        } finally {
            clearTimeout(timeout);
            clearTimeout(silence);
            connection.dispose();
            // A server that never started has no process to wait for.
            if (server.pid !== undefined) {
                server.kill();
                await ended;
            }
        }

        return { errors: [...published.values()].flat(), symbols };
    });
}

async function searchSymbols(connection: MessageConnection, errors: readonly CompileError[]): Promise<Map<string, VerseSymbol[]>> {
    const symbols = new Map<string, VerseSymbol[]>();
    const search = async (names: Iterable<string>): Promise<void> => {
        for (const name of new Set(names)) {
            if (!symbols.has(name)) {
                symbols.set(name, (await connection.sendRequest<VerseSymbol[] | null>("workspace/symbol", { query: name })) ?? []);
            }
        }
    };

    const identifiers = errors.flatMap(({ message }) => /Unknown identifier `(\w+)`/.exec(message)?.[1] ?? []);
    await search(identifiers);
    await search(identifiers.flatMap((identifier) => symbols.get(identifier)!.flatMap(({ name }) => (name.endsWith(`:)${identifier}`) ? (name.match(/[\w@.]+(?=[/:])/g) ?? []) : []))));
    return symbols;
}

/** `uri` in one spelling: the server and Node differ in the drive's case and in escaping its colon. */
function comparableUri(uri: string): string {
    return uri.replace(/%3a/gi, ":").toLowerCase();
}
