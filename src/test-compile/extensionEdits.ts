import { AsyncLocalStorage } from "async_hooks";
import * as path from "path";
import * as vscode from "vscode";
import { CommandsDependencies, CommandsHandler } from "../commands/CommandsHandler";
import { DiagnosticsHandler } from "../diagnostics/DiagnosticsHandler";
import { ImportCodeActionProvider, ImportHandler } from "../imports";
import { QualifiedNameReplacement } from "../types";
import { CompileResult } from "./verseCompiler";

/** The project around an edited file. Paths are relative to its `Content` folder. */
export interface EditedProject extends CompileResult {
    editedFile: string;
    files: readonly string[];
}

/** Runs one of the extension's edits on the text of the edited file, given what the compiler says, and returns the new text. */
export type ExtensionEdit = (text: string, project: EditedProject) => Promise<string>;

/** The import the extension adds by itself when the compiler reports a missing one. */
export const autoImport: ExtensionEdit = (text, project) =>
    withOpenDocument(text, project, async (document) => {
        const handler = new DiagnosticsHandler(outputChannel(), newImportHandler(), () => false);
        handler.setDelay(0);
        try {
            await handler.handle(document);
            await handledDiagnostics(handler);
        } finally {
            handler.dispose();
        }
    });

/** The Optimize Imports command. */
export const optimizeImports: ExtensionEdit = (text, project) =>
    withOpenDocument(text, project, async (document) => {
        // The command reads no other collaborator before its edit is applied.
        const commands = new CommandsHandler({ importHandler: newImportHandler() } as CommandsDependencies);
        if (!(await commands.organizeImportsInDocument(document))) {
            throw new Error("Optimize Imports reported that it did not apply its edit");
        }
    });

/** The first replacement that the quick fixes offer for each error. */
export const replaceWithQualifiedName: ExtensionEdit = (text, project) =>
    withOpenDocument(text, project, async (document) => {
        const importHandler = newImportHandler();
        const provider = new ImportCodeActionProvider(outputChannel(), importHandler);
        // The command reads no other collaborator.
        const commands = new CommandsHandler({ importHandler } as CommandsDependencies);
        const token = { isCancellationRequested: false } as vscode.CancellationToken;
        // The last one first, so that no replacement moves the range of one still to come.
        const diagnostics = [...vscode.languages.getDiagnostics(document.uri)].sort(({ range: { start: a } }, { range: { start: b } }) => b.line - a.line || b.character - a.character);
        for (const diagnostic of diagnostics) {
            const actions = await provider.provideCodeActions(document, diagnostic.range, { diagnostics: [diagnostic] } as unknown as vscode.CodeActionContext, token);
            const command = actions?.map((action) => action.command).find((candidate) => candidate?.command === "verseAutoImports.replaceWithQualifiedName");
            if (command) {
                const [, replacement] = command.arguments as [vscode.TextDocument, QualifiedNameReplacement];
                await commands.replaceWithQualifiedName(document, replacement);
            }
        }
    });

interface OpenDocument {
    text: string;
    diagnostics: vscode.Diagnostic[];
}

/** The open documents by URI, so that edits of several documents can run side by side. */
const openDocuments = new Map<string, OpenDocument>();
let documentCount = 0;

/** The project of the edit in progress. Edits run side by side, and a lookup does not say which document it is for. */
const currentProject = new AsyncLocalStorage<EditedProject & { contentFolder: string }>();

function answerLookups(): void {
    const project = () => {
        const current = currentProject.getStore();
        if (!current) {
            throw new Error("The extension made a lookup outside an edit");
        }
        return current;
    };
    jest.mocked(vscode.commands.executeCommand).mockImplementation(async (command: string, name: string) => {
        const symbols = command === "vscode.executeWorkspaceSymbolProvider" ? project().symbols.get(name) : undefined;
        if (!symbols) {
            throw new Error(`The compile did not record an answer for ${command} ${name}`);
        }
        return symbols;
    });
    jest.mocked(vscode.workspace.findFiles).mockImplementation(async (pattern) => {
        const folder = /^\*\*\/(\w+)\/\*\*\/\*\.verse$/.exec(String(pattern))?.[1];
        if (folder === undefined) {
            throw new Error(`The compile test cannot search for ${String(pattern)}`);
        }
        const { files, contentFolder } = project();
        return files.filter((file) => file.split("/").slice(0, -1).includes(folder)).map((file) => vscode.Uri.file(path.join(contentFolder, file)));
    });
}

async function withOpenDocument(text: string, project: EditedProject, edit: (document: vscode.TextDocument) => Promise<void>): Promise<string> {
    answerLookups();
    jest.mocked(vscode.languages.getDiagnostics as (uri: vscode.Uri) => vscode.Diagnostic[]).mockImplementation((uri) => openDocument(uri).diagnostics);
    jest.mocked(vscode.workspace.applyEdit).mockImplementation(async (workspaceEdit) => {
        for (const [uri, edits] of workspaceEdit.entries()) {
            const document = openDocument(uri);
            document.text = applyTextEdits(document.text, edits);
        }
        return true;
    });

    const contentFolder = path.resolve("Content", `document${++documentCount}`);
    const uri = vscode.Uri.file(path.join(contentFolder, project.editedFile));
    const state: OpenDocument = {
        text,
        diagnostics: project.errors.map(({ code, message, range }) => ({ code, message, range, severity: vscode.DiagnosticSeverity.Error }) as vscode.Diagnostic),
    };
    openDocuments.set(uri.toString(), state);
    try {
        const document = {
            uri,
            languageId: "verse",
            eol: text.includes("\r\n") ? vscode.EndOfLine.CRLF : vscode.EndOfLine.LF,
            getText: (range?: vscode.Range) => {
                const offset = offsetsIn(state.text);
                return range ? state.text.slice(offset(range.start), offset(range.end)) : state.text;
            },
            lineAt: (line: number) => ({ text: state.text.split(/\r?\n/)[line] }),
        } as vscode.TextDocument;
        await currentProject.run({ ...project, contentFolder }, () => edit(document));
        return state.text;
    } finally {
        openDocuments.delete(uri.toString());
    }
}

function openDocument(uri: vscode.Uri): OpenDocument {
    const document = openDocuments.get(uri.toString());
    if (!document) {
        throw new Error(`The extension used a document that is not open: ${uri.toString()}`);
    }
    return document;
}

/** A function that gives the offset in `text` of a position. */
function offsetsIn(text: string): (position: vscode.Position) => number {
    const lineStarts = [0, ...[...text.matchAll(/\r\n|\n/g)].map((lineEnd) => lineEnd.index + lineEnd[0].length)];
    return ({ line, character }) => (line < lineStarts.length ? lineStarts[line] + character : text.length);
}

/** `text` after `edits`, which all name positions in the text as it was, as VS Code applies them. */
export function applyTextEdits(text: string, edits: readonly vscode.TextEdit[]): string {
    const offsetAt = offsetsIn(text);

    let result = "";
    let cursor = 0;
    const byPosition = edits.map(({ range, newText }) => ({ start: offsetAt(range.start), end: offsetAt(range.end), newText })).sort((a, b) => a.start - b.start);
    for (const { start, end, newText } of byPosition) {
        if (start < cursor) {
            throw new Error("Overlapping ranges are not allowed");
        }
        result += text.slice(cursor, start) + newText;
        cursor = end;
    }
    return result + text.slice(cursor);
}

function newImportHandler(): ImportHandler {
    return new ImportHandler(outputChannel());
}

function outputChannel(): vscode.OutputChannel {
    return vscode.window.createOutputChannel("compile test");
}

/** Waits until the handler has no timer armed and no document in work. */
async function handledDiagnostics(handler: DiagnosticsHandler): Promise<void> {
    const { pendingTimers, runningPasses } = handler as unknown as { pendingTimers: Map<string, unknown>; runningPasses: Map<string, unknown> };
    while (pendingTimers.size > 0 || runningPasses.size > 0) {
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}
