import { AsyncLocalStorage } from "async_hooks";
import * as path from "path";
import * as vscode from "vscode";
import { CommandsDependencies, CommandsHandler } from "../commands/CommandsHandler";
import { DiagnosticsHandler } from "../diagnostics/DiagnosticsHandler";
import { ImportCodeActionProvider, ImportHandler } from "../imports";
import { QualifiedNameReplacement } from "../types";
import { applyTextEdits, documentOver, filesBelowFolder, toDiagnostic, toSymbolInformation } from "./documents";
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
        const handler = new DiagnosticsHandler(newImportHandler(), () => false);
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

/** The imports that the quick fixes offer for the errors, in the order of the menu. */
export async function offeredImports(text: string, project: EditedProject): Promise<string[]> {
    const offered: string[] = [];
    await withOpenDocument(text, project, async (document) => {
        offered.push(...(await importQuickFixes(document, newImportHandler())).map(([, importStatement]) => importStatement));
    });
    return offered;
}

/** The quick fix that adds `importStatement`. */
export const addOfferedImport =
    (importStatement: string): ExtensionEdit =>
    (text, project) =>
        withOpenDocument(text, project, async (document) => {
            const importHandler = newImportHandler();
            const fix = (await importQuickFixes(document, importHandler)).find(([, offered]) => offered === importStatement);
            if (!fix) {
                throw new Error(`No quick fix offers ${importStatement}`);
            }
            // The command reads no other collaborator.
            await new CommandsHandler({ importHandler } as CommandsDependencies).addSingleImport(...fix);
        });

/** The arguments of the command behind each quick fix that adds an import. */
async function importQuickFixes(document: vscode.TextDocument, importHandler: ImportHandler): Promise<Parameters<CommandsHandler["addSingleImport"]>[]> {
    const diagnostics = vscode.languages.getDiagnostics(document.uri);
    const token = { isCancellationRequested: false } as vscode.CancellationToken;
    const actions = await new ImportCodeActionProvider(importHandler).provideCodeActions(document, diagnostics[0].range, { diagnostics } as unknown as vscode.CodeActionContext, token);
    return (actions ?? []).flatMap(({ command }) => (command?.command === "verseAutoImports.addSingleImport" ? [command.arguments as Parameters<CommandsHandler["addSingleImport"]>] : []));
}

/** The first replacement that the quick fixes offer for each error. */
export const replaceWithQualifiedName: ExtensionEdit = (text, project) =>
    withOpenDocument(text, project, async (document) => {
        const importHandler = newImportHandler();
        const provider = new ImportCodeActionProvider(importHandler);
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
        return symbols.map(toSymbolInformation);
    });
    jest.mocked(vscode.workspace.findFiles).mockImplementation(async (pattern) => {
        const { files, contentFolder } = project();
        return filesBelowFolder(String(pattern), files, contentFolder);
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
        diagnostics: project.errors.map(toDiagnostic),
    };
    openDocuments.set(uri.toString(), state);
    try {
        await currentProject.run({ ...project, contentFolder }, () => edit(documentOver(uri, () => state.text)));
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
    return new ImportHandler();
}

/** Waits until the handler has no timer armed and no document in work. */
async function handledDiagnostics(handler: DiagnosticsHandler): Promise<void> {
    const { pendingTimers, runningPasses } = handler as unknown as { pendingTimers: Map<string, unknown>; runningPasses: Map<string, unknown> };
    while (pendingTimers.size > 0 || runningPasses.size > 0) {
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}
