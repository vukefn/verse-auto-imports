import * as path from "path";
import * as vscode from "vscode";
import { CommandsDependencies, CommandsHandler } from "../commands/CommandsHandler";
import { DiagnosticsHandler } from "../diagnostics/DiagnosticsHandler";
import { ImportCodeActionProvider, ImportHandler, ImportPathConverter } from "../imports";
import { QualifiedNameReplacement } from "../types";
import { applyTextEdits, documentOver, toDiagnostic } from "./documents";
import { CompileError } from "./verseServer";

/** Runs one of the extension's edits on a file, given the compiler's errors in it, and returns the new text. */
export type ExtensionEdit = (text: string, errors: readonly CompileError[]) => Promise<string>;

/** The import the extension adds by itself when the compiler reports a missing one. */
export const autoImport: ExtensionEdit = (text, errors) =>
    withOpenDocument(text, errors, async (document) => {
        const handler = new DiagnosticsHandler(
            outputChannel(),
            newImportHandler(),
            () => false,
            async () => undefined,
        );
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
        const importPathConverter = { whenChecked: async () => undefined } as unknown as ImportPathConverter;
        const commands = new CommandsHandler({ importHandler: newImportHandler(), importPathConverter } as CommandsDependencies);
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
        diagnostics: errors.map(toDiagnostic),
    };
    openDocuments.set(uri.toString(), state);
    try {
        await edit(documentOver(uri, () => state.text));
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
