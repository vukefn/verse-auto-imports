import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { FileSystemWatcher } from "../__mocks__/vscode";
import { ConversionReport, ImportPathConverter } from "../imports";
import { ProjectPathHandler } from "../project";
import { applyTextEdits, documentOver, filesMatching, toDiagnostic } from "./documents";
import { PROJECT_VERSE_PATH, VerseSources, withVerseProject } from "./verseProject";
import { CompileError, FileEvent, VerseServer, withVerseServer } from "./verseServer";

/** A conversion of every import in one file, on a language server that follows the edits. */
export interface FileConversion {
    file: string;
    to: "absolute" | "relative";
    /** Files that the user types over just before the conversion, with a text that the server has not compiled then. */
    typed?: VerseSources;
    /** Files that the user opens just before that. */
    opened?: readonly string[];
    /** Closed files that another program writes just before the conversion, or deletes, for a null. */
    onDisk?: Readonly<Record<string, string | null>>;
    /** Whether UEFN writes the project file again just before the conversion. */
    rewritesProject?: boolean;
    /** The path to take for an import that the compiler calls ambiguous. */
    pick?: string;
    /** Whether the user confirms a single path that is offered. Without it, such an import stays as it is. */
    confirms?: boolean;
}

export interface ConvertedFile {
    text: string;
    /** What the converter reported. Of an absolute conversion, also what it left to pick from. */
    report: ConversionReport;
}

/**
 * Runs `conversions` one after another on a project with `sources`, wired to
 * the server as Epic's extension wires VS Code to it, and returns the outcome
 * of each file.
 */
export async function convertFiles(serverPath: string, sources: VerseSources, conversions: readonly FileConversion[]): Promise<Map<string, ConvertedFile>> {
    return withVerseProject(sources, "", async (project) => {
        const texts = new Map(Object.entries(sources));
        const errorsIn = new Map<string, CompileError[]>();
        const fileAt = (uri: vscode.Uri): string => path.relative(project.contentFolder, uri.fsPath).replace(/\\/g, "/");

        const watchers: FileSystemWatcher[] = [];
        jest.mocked(vscode.workspace.createFileSystemWatcher).mockImplementation((pattern) => {
            watchers.push(new FileSystemWatcher(pattern));
            return watchers[watchers.length - 1] as unknown as vscode.FileSystemWatcher;
        });
        const openListeners = listenersOf(vscode.workspace.onDidOpenTextDocument);
        const listeners = listenersOf(vscode.workspace.onDidChangeTextDocument);
        const resultListeners = listenersOf(vscode.languages.onDidChangeDiagnostics);

        return withVerseServer(
            serverPath,
            project,
            Object.keys(sources),
            (file, errors) => errorsIn.set(file, errors),
            async (server) => {
                const change = async (uri: vscode.Uri, text: string, contentChanges: unknown[]): Promise<void> => {
                    texts.set(fileAt(uri), text);
                    listeners.forEach((listener) => listener({ document: { uri }, contentChanges } as unknown as vscode.TextDocumentChangeEvent));
                    await server.change(fileAt(uri), text);
                };
                connectVSCode(server, texts, errorsIn, fileAt, change);
                jest.mocked(vscode.workspace.findFiles).mockImplementation(async (pattern) => filesMatching(String(pattern), [...texts.keys()], project.contentFolder));
                jest.mocked(vscode.workspace.getWorkspaceFolder).mockReturnValue({ uri: vscode.Uri.file(project.contentFolder), name: "Content", index: 0 });
                const converter = new ImportPathConverter({ getProjectVersePath: async () => PROJECT_VERSE_PATH, getRootPluginName: async () => null } as unknown as ProjectPathHandler);

                const open = async (file: string): Promise<void> => {
                    const document = { uri: vscode.Uri.file(path.join(project.contentFolder, file)) } as vscode.TextDocument;
                    Object.assign(vscode.workspace, { textDocuments: [...vscode.workspace.textDocuments, document] });
                    openListeners.forEach((listener) => listener(document));
                    await server.open(file, texts.get(file)!);
                };
                const writeToDisk = async (file: string, text: string | null): Promise<void> => {
                    const fsPath = path.join(project.contentFolder, file);
                    if (text === null) {
                        fs.rmSync(fsPath);
                        texts.delete(file);
                    } else {
                        fs.mkdirSync(path.dirname(fsPath), { recursive: true });
                        fs.writeFileSync(fsPath, text);
                    }
                    const event = text === null ? FileEvent.Deleted : texts.has(file) ? FileEvent.Changed : FileEvent.Made;
                    if (text !== null) texts.set(file, text);
                    fireFileEvent(watchers, fsPath, event);
                    await server.fileEvent(fsPath, event);
                };
                for (const { file } of conversions) {
                    await open(file);
                }

                const converted = new Map<string, ConvertedFile>();
                for (const { file, to, pick, confirms, typed = {}, opened = [], onDisk = {}, rewritesProject } of conversions) {
                    const document = documentOver(vscode.Uri.file(path.join(project.contentFolder, file)), () => texts.get(file)!);
                    // The server is silent while it compiles the edit before
                    // this one, for longer than a lookup waits.
                    await server.symbols(file);
                    for (const openedFile of opened) {
                        await open(openedFile);
                    }
                    for (const [writtenFile, text] of Object.entries(onDisk)) {
                        await writeToDisk(writtenFile, text);
                    }
                    if (rewritesProject) {
                        fireFileEvent(watchers, project.projectFile, FileEvent.Changed);
                        await server.fileEvent(project.projectFile, FileEvent.Changed);
                    }
                    for (const [typedFile, text] of Object.entries(typed)) {
                        await change(vscode.Uri.file(path.join(project.contentFolder, typedFile)), text, [{ range: new vscode.Range(0, 0, 0, 0), text: "" }]);
                    }
                    const report = await converter.inTurn(document, async () => {
                        if (to === "relative") return converter.convertToRelativePath(document);

                        const resolved = await converter.convertToFullPath(document);
                        for (const conversion of resolved.conversions) {
                            await converter.applyConversion(document, conversion, pick ?? (confirms ? conversion.possiblePaths?.[0] : undefined));
                        }
                        return resolved;
                    });
                    converted.set(file, { text: texts.get(file)!, report });
                }
                return converted;
            },
            (digestPath) => resultListeners.forEach((listener) => listener({ uris: [vscode.Uri.file(digestPath)] })),
        );
    });
}

/** Tells the watchers of the code under test what happened to a file. */
function fireFileEvent(watchers: readonly FileSystemWatcher[], fsPath: string, event: FileEvent): void {
    for (const watcher of watchers.filter(({ globPattern }) => String(globPattern).includes(path.extname(fsPath).slice(1)))) {
        if (event === FileEvent.Made) watcher.fireCreate(fsPath);
        else if (event === FileEvent.Changed) watcher.fireChange(fsPath);
        else watcher.fireDelete(fsPath);
    }
}

/** The listeners that code under test adds to an event of the mocked VS Code from now on. */
function listenersOf<T>(event: vscode.Event<T>): Set<(value: T) => unknown> {
    const listeners = new Set<(value: T) => unknown>();
    jest.mocked(event).mockImplementation((listener) => {
        listeners.add(listener);
        return { dispose: () => listeners.delete(listener) } as unknown as vscode.Disposable;
    });
    return listeners;
}

/** Answers the calls that the converter makes to VS Code from the server, and sends it each edit. */
function connectVSCode(
    server: VerseServer,
    texts: Map<string, string>,
    errorsIn: ReadonlyMap<string, CompileError[]>,
    fileAt: (uri: vscode.Uri) => string,
    change: (uri: vscode.Uri, text: string, contentChanges: unknown[]) => Promise<void>,
): void {
    jest.mocked(vscode.workspace.fs.readFile).mockImplementation(async ({ fsPath }) => fs.promises.readFile(fsPath));
    jest.mocked(vscode.extensions.getExtension).mockReturnValue({} as vscode.Extension<unknown>);
    jest.mocked(vscode.languages.getDiagnostics as (uri: vscode.Uri) => vscode.Diagnostic[]).mockImplementation((uri?) =>
        uri === undefined ? [] : uri.fsPath.endsWith(".digest.verse") ? [{} as vscode.Diagnostic] : (errorsIn.get(fileAt(uri)) ?? []).map(toDiagnostic),
    );
    jest.mocked(vscode.commands.executeCommand).mockImplementation(async (command: string, ...args: unknown[]) => {
        if (command === "vscode.executeWorkspaceSymbolProvider") return server.symbols(args[0] as string);
        if (command !== "vscode.executeHoverProvider") throw new Error(`Unexpected command: ${command}`);
        const [uri, position] = args as [vscode.Uri, vscode.Position];
        const value = await server.hover(fileAt(uri), position);
        return value === null ? [] : [{ contents: [{ value }] }];
    });
    jest.mocked(vscode.workspace.applyEdit).mockImplementation(async (edit) => {
        for (const [uri, edits] of edit.entries()) {
            await change(
                uri,
                applyTextEdits(texts.get(fileAt(uri))!, edits),
                edits.map(({ range, newText }) => ({ range, text: newText })),
            );
        }
        return true;
    });
}
