import * as path from "path";
import * as vscode from "vscode";
import { CommandsDependencies, CommandsHandler } from "../commands/CommandsHandler";
import { DiagnosticsHandler } from "../diagnostics/DiagnosticsHandler";
import { ImportCodeActionProvider, ImportHandler } from "../imports";
import { QualifiedNameReplacement } from "../types";
import { CompileError } from "./verseCompiler";

/** Runs one of the extension's edits on a file, given the compiler's errors in it, and returns the new text. */
export type ExtensionEdit = (text: string, errors: readonly CompileError[]) => Promise<string>;

/** The import the extension adds by itself when the compiler reports a missing one. */
export const autoImport: ExtensionEdit = (text, errors) =>
    withOpenDocument(text, errors, async (document) => {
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
export const optimizeImports: ExtensionEdit = (text, errors) =>
    withOpenDocument(text, errors, async (document) => {
        // The command reads no other collaborator before its edit is applied.
        const commands = new CommandsHandler({ importHandler: newImportHandler() } as CommandsDependencies);
        if (!(await commands.organizeImportsInDocument(document))) {
            throw new Error("Optimize Imports reported that it did not apply its edit");
        }
    });

/** The first replacement that the quick fixes offer for each error. */
export const replaceWithQualifiedName: ExtensionEdit = (text, errors) =>
    withOpenDocument(text, errors, async (document) => {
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

async function withOpenDocument(text: string, errors: readonly CompileError[], edit: (document: vscode.TextDocument) => Promise<void>): Promise<string> {
    jest.mocked(vscode.languages.getDiagnostics as (uri: vscode.Uri) => vscode.Diagnostic[]).mockImplementation((uri) => openDocument(uri).diagnostics);
    jest.mocked(vscode.workspace.applyEdit).mockImplementation(async (workspaceEdit) => {
        for (const [uri, edits] of workspaceEdit.entries()) {
            const document = openDocument(uri);
            document.text = applyTextEdits(document.text, edits);
        }
        return true;
    });

    const uri = vscode.Uri.file(path.resolve("Content", `document${++documentCount}`, "main.verse"));
    const state: OpenDocument = {
        text,
        diagnostics: errors.map(({ code, message, range }) => ({ code, message, range, severity: vscode.DiagnosticSeverity.Error }) as vscode.Diagnostic),
    };
    openDocuments.set(uri.toString(), state);
    try {
        await edit({
            uri,
            languageId: "verse",
            eol: text.includes("\r\n") ? vscode.EndOfLine.CRLF : vscode.EndOfLine.LF,
            getText: (range?: vscode.Range) => {
                const offset = offsetsIn(state.text);
                return range ? state.text.slice(offset(range.start), offset(range.end)) : state.text;
            },
            lineAt: (line: number) => ({ text: state.text.split(/\r?\n/)[line] }),
        } as vscode.TextDocument);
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
    const { pendingTimers, processingDocuments } = handler as unknown as { pendingTimers: Map<string, unknown>; processingDocuments: Set<string> };
    while (pendingTimers.size > 0 || processingDocuments.size > 0) {
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}
