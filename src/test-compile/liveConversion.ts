import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { ConversionReport, ImportPathConverter } from "../imports";
import { ProjectPathHandler } from "../project";
import { applyTextEdits, documentOver, findVerseFiles, toDiagnostic, toSymbolInformation } from "./documents";
import { PROJECT_NAME, PROJECT_VERSE_PATH, VerseProject, VerseSources, withVerseProject } from "./verseProject";
import { CompileError, FileEvent, VerseServer, withVerseServer } from "./verseServer";

/** A conversion of every import in one file, on a language server that follows the edits. */
export interface FileConversion {
    file: string;
    to: "absolute" | "relative";
    /** Files that the user types over just before the conversion, with a text that the server has not compiled then. */
    typed?: VerseSources;
    /** What else happens to the project's files. */
    change?: (project: LiveProject) => Promise<void>;
    /** When `change` happens, "before" the conversion unless given: while the server starts, or after its first answer to the conversion. */
    moment?: "start" | "before" | "lookup";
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

export interface ConversionOutcome {
    converted: Map<string, ConvertedFile>;
    /** The project after all conversions, with the text of the editor for a file with unsaved changes. */
    sources: VerseSources;
    assetsDigest: string;
}

/**
 * Runs `conversions` one after another on a project with `sources`, wired to
 * the server as Epic's extension wires VS Code to it.
 *
 * @param assetsDigest What UEFN generated for the project's assets.
 */
export async function convertFiles(serverPath: string, sources: VerseSources, conversions: readonly FileConversion[], assetsDigest: string): Promise<ConversionOutcome> {
    return withVerseProject(sources, assetsDigest, async (project) => {
        const errorsIn = new Map<string, CompileError[]>();
        const resultListeners = listenersOf(vscode.languages.onDidChangeDiagnostics);

        return withVerseServer(
            serverPath,
            project,
            Object.keys(sources),
            (file, errors) => errorsIn.set(file, errors),
            async (server) => {
                const live = new LiveProject(project, server);
                let onAnswer: (() => Promise<void>) | undefined;
                connectVSCode(server, live, errorsIn, async () => {
                    const change = onAnswer;
                    onAnswer = undefined;
                    await change?.();
                });
                jest.mocked(vscode.workspace.getWorkspaceFolder).mockReturnValue({ uri: vscode.Uri.file(project.contentFolder), name: "Content", index: 0 });
                const converter = new ImportPathConverter({
                    getProjectVersePath: async () => PROJECT_VERSE_PATH,
                    getProjectFileDirectory: async () => project.projectDirectory,
                    getRootPluginName: async () => PROJECT_NAME,
                } as unknown as ProjectPathHandler);

                for (const { file } of conversions) {
                    await live.open(file);
                }
                for (const { change, moment } of conversions) {
                    if (moment === "start") await change?.(live);
                }

                const converted = new Map<string, ConvertedFile>();
                for (const { file, to, pick, confirms, typed = {}, change, moment = "before" } of conversions) {
                    const document = live.documentOf(file);
                    // The server is silent while it compiles the edit before
                    // this one, for longer than a lookup waits.
                    if (moment !== "start") await server.symbols(file);
                    if (moment === "before") await change?.(live);
                    if (moment === "lookup") onAnswer = async () => change?.(live);
                    for (const [typedFile, text] of Object.entries(typed)) {
                        await live.type(typedFile, text);
                    }
                    const report = await converter.inTurn(document, async () => {
                        if (to === "relative") return converter.convertToRelativePath(document);

                        const resolved = await converter.convertToAbsolutePath(document);
                        for (const conversion of resolved.conversions) {
                            await converter.applyConversion(document, conversion, pick ?? (confirms ? conversion.possiblePaths?.[0] : undefined));
                        }
                        return resolved;
                    });
                    converted.set(file, { text: document.getText(), report });
                }
                return { converted, sources: live.sources(), assetsDigest: fs.readFileSync(project.assetsDigestFile, "utf8") };
            },
            (digestPath) => resultListeners.forEach((listener) => listener({ uris: [vscode.Uri.file(digestPath)] })),
        );
    });
}

/** The files of a project on the disk and in the editor, with a server that hears of them what Epic's extension tells it. */
export class LiveProject {
    private readonly editor = new Map<string, { text: string; version: number; isDirty: boolean }>();
    private readonly editListeners = listenersOf(vscode.workspace.onDidChangeTextDocument);

    constructor(
        readonly project: VerseProject,
        private readonly server: VerseServer,
    ) {
        this.showDocuments();
    }

    /** Opens a file, with an unsaved text when VS Code restores one. */
    async open(file: string, unsavedText?: string): Promise<void> {
        const text = unsavedText ?? fs.readFileSync(this.pathOf(file), "utf8");
        this.editor.set(file, { text, version: 1, isDirty: unsavedText !== undefined });
        this.showDocuments();
        await this.server.open(file, text);
    }

    /** Types over a file, which opens before when it is closed. */
    async type(file: string, text: string, contentChanges: unknown[] = [{ range: new vscode.Range(0, 0, 0, 0), text: "" }]): Promise<void> {
        const version = this.editor.get(file)?.version;
        if (version === undefined) await this.open(file);
        this.editor.set(file, { text, version: (version ?? 1) + 1, isDirty: true });
        this.showDocuments();
        this.editListeners.forEach((listener) => listener({ document: this.documentOf(file), contentChanges } as unknown as vscode.TextDocumentChangeEvent));
        await this.server.change(file, text);
    }

    /** Lets another program write a closed file. Epic's extension holds the event for a moment, which `isHeld` makes longer than the conversion. */
    async write(file: string, text: string, isHeld = false): Promise<void> {
        const event = fs.existsSync(this.pathOf(file)) ? FileEvent.Changed : FileEvent.Made;
        fs.mkdirSync(path.dirname(this.pathOf(file)), { recursive: true });
        fs.writeFileSync(this.pathOf(file), text);
        if (!isHeld) await this.server.fileEvent(this.pathOf(file), event);
    }

    async remove(file: string, isHeld = false): Promise<void> {
        fs.rmSync(this.pathOf(file));
        if (!isHeld) await this.server.fileEvent(this.pathOf(file), FileEvent.Deleted);
    }

    /** Renames a folder, of which the server hears nothing: the event names no Verse file. */
    renameFolder(from: string, to: string): void {
        fs.renameSync(this.pathOf(from), this.pathOf(to));
    }

    documentOf(file: string): vscode.TextDocument {
        const state = () => this.editor.get(file)!;
        const document = documentOver(vscode.Uri.file(this.pathOf(file)), () => state().text);
        return Object.defineProperties(document, { version: { get: () => state().version }, isDirty: { get: () => state().isDirty } });
    }

    fileAt(uri: vscode.Uri): string {
        return path.relative(this.project.contentFolder, uri.fsPath).replace(/\\/g, "/");
    }

    sources(): VerseSources {
        const onDisk = (fs.readdirSync(this.project.contentFolder, { recursive: true }) as string[]).filter((file) => file.endsWith(".verse")).map((file) => file.replace(/\\/g, "/"));
        const unsaved = [...this.editor].filter(([, { isDirty }]) => isDirty).map(([file, { text }]) => [file, text]);
        return { ...Object.fromEntries(onDisk.map((file) => [file, fs.readFileSync(this.pathOf(file), "utf8")])), ...Object.fromEntries(unsaved) };
    }

    private pathOf(file: string): string {
        return path.join(this.project.contentFolder, file);
    }

    private showDocuments(): void {
        Object.assign(vscode.workspace, { textDocuments: [...this.editor.keys()].map((file) => this.documentOf(file)) });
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

/**
 * Answers the calls that the converter makes to VS Code from the disk and the
 * server, and sends the server each edit.
 *
 * @param afterAnswer Runs after each answer of the server, before the converter gets it.
 */
function connectVSCode(server: VerseServer, live: LiveProject, errorsIn: ReadonlyMap<string, CompileError[]>, afterAnswer: () => Promise<void>): void {
    jest.mocked(vscode.extensions.getExtension).mockReturnValue({} as vscode.Extension<unknown>);
    jest.mocked(vscode.workspace.findFiles).mockImplementation(async (pattern) => findVerseFiles(pattern, live.project));
    jest.mocked(vscode.workspace.fs.readFile).mockImplementation(async ({ fsPath }) => fs.promises.readFile(fsPath));
    jest.mocked(vscode.workspace.fs.readDirectory).mockImplementation(async ({ fsPath }) =>
        (await fs.promises.readdir(fsPath, { withFileTypes: true })).map((entry) => [entry.name, entry.isDirectory() ? vscode.FileType.Directory : vscode.FileType.File]),
    );
    jest.mocked(vscode.languages.getDiagnostics as (uri: vscode.Uri) => vscode.Diagnostic[]).mockImplementation((uri) =>
        uri.fsPath.endsWith(".digest.verse") ? [{} as vscode.Diagnostic] : (errorsIn.get(live.fileAt(uri)) ?? []).map(toDiagnostic),
    );
    const ask = async (command: string, args: unknown[]): Promise<unknown> => {
        if (command === "vscode.executeWorkspaceSymbolProvider") return (await server.symbols(args[0] as string)).map(toSymbolInformation);
        if (command !== "vscode.executeHoverProvider") throw new Error(`Unexpected command: ${command}`);
        const [uri, position] = args as [vscode.Uri, vscode.Position];
        const value = await server.hover(live.fileAt(uri), position);
        return value === null ? [] : [{ contents: [{ value }] }];
    };
    jest.mocked(vscode.commands.executeCommand).mockImplementation(async (command: string, ...args: unknown[]) => {
        const answer = await ask(command, args);
        await afterAnswer();
        return answer;
    });
    jest.mocked(vscode.workspace.applyEdit).mockImplementation(async (edit) => {
        for (const [uri, edits] of edit.entries()) {
            await live.type(
                live.fileAt(uri),
                applyTextEdits(live.documentOf(live.fileAt(uri)).getText(), edits),
                edits.map(({ range, newText }) => ({ range, text: newText })),
            );
        }
        return true;
    });
}
