import * as path from "path";
import * as vscode from "vscode";
import { ConversionReport, ImportPathConverter } from "../imports";
import { ProjectPathHandler } from "../project";
import { applyTextEdits, documentOver, filesBelowFolder, toDiagnostic } from "./documents";
import { PROJECT_VERSE_PATH, VerseSources, withVerseProject } from "./verseProject";
import { CompileError, VerseServer, withVerseServer } from "./verseServer";

/** A conversion of every import in one file, on a language server that follows the edits. */
export interface FileConversion {
    file: string;
    to: "absolute" | "relative";
    /** The path to take for an import that the compiler calls ambiguous. A single offered path needs none. */
    pick?: string;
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

        return withVerseServer(
            serverPath,
            project,
            Object.keys(sources),
            (file, errors) => errorsIn.set(file, errors),
            async (server) => {
                connectVSCode(server, texts, errorsIn, fileAt);
                jest.mocked(vscode.workspace.findFiles).mockImplementation(async (pattern) => filesBelowFolder(String(pattern), [...texts.keys()], project.contentFolder));
                jest.mocked(vscode.workspace.getWorkspaceFolder).mockReturnValue({ uri: vscode.Uri.file(project.contentFolder), name: "Content", index: 0 });
                const converter = new ImportPathConverter({ getProjectVersePath: async () => PROJECT_VERSE_PATH, getRootPluginName: async () => null } as unknown as ProjectPathHandler);

                for (const { file } of conversions) {
                    await server.open(file, texts.get(file)!);
                }

                const converted = new Map<string, ConvertedFile>();
                for (const { file, to, pick } of conversions) {
                    const document = documentOver(vscode.Uri.file(path.join(project.contentFolder, file)), () => texts.get(file)!);
                    // The server is silent while it compiles the edit before
                    // this one, for longer than a lookup waits.
                    await server.symbols(file);
                    const report = await converter.inTurn(document, async () => {
                        if (to === "relative") return converter.convertToRelativePath(document);

                        const resolved = await converter.convertToFullPath(document);
                        for (const conversion of resolved.conversions) {
                            await converter.applyConversion(document, conversion, pick ?? (conversion.possiblePaths?.length === 1 ? conversion.possiblePaths[0] : undefined));
                        }
                        return resolved;
                    });
                    converted.set(file, { text: texts.get(file)!, report });
                }
                return converted;
            },
        );
    });
}

/** Answers the calls that the converter makes to VS Code from the server, and sends it each edit. */
function connectVSCode(server: VerseServer, texts: Map<string, string>, errorsIn: ReadonlyMap<string, CompileError[]>, fileAt: (uri: vscode.Uri) => string): void {
    jest.mocked(vscode.extensions.getExtension).mockReturnValue({} as vscode.Extension<unknown>);
    jest.mocked(vscode.languages.getDiagnostics as (uri: vscode.Uri) => vscode.Diagnostic[]).mockImplementation((uri) => (errorsIn.get(fileAt(uri)) ?? []).map(toDiagnostic));
    jest.mocked(vscode.commands.executeCommand).mockImplementation(async (command: string, ...args: unknown[]) => {
        if (command === "vscode.executeWorkspaceSymbolProvider") return server.symbols(args[0] as string);
        if (command !== "vscode.executeHoverProvider") throw new Error(`Unexpected command: ${command}`);
        const [uri, position] = args as [vscode.Uri, vscode.Position];
        const value = await server.hover(fileAt(uri), position);
        return value === null ? [] : [{ contents: [{ value }] }];
    });
    jest.mocked(vscode.workspace.applyEdit).mockImplementation(async (edit) => {
        for (const [uri, edits] of edit.entries()) {
            const file = fileAt(uri);
            const text = applyTextEdits(texts.get(file)!, edits);
            texts.set(file, text);
            await server.change(file, text);
        }
        return true;
    });
}
