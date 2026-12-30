import * as vscode from "vscode";
import { CommandsHandler, CommandsDependencies } from "../CommandsHandler";
import { logger } from "../../utils";
import { ImportPassResult } from "../../diagnostics";
import { ConversionReport, ImportConversionResult, ImportHandler, ImportPathConverter } from "../../imports";
import { StatusBarHandler } from "../../ui";

// VS Code can reject an edit, for a stale document version or a read-only file. A
// command must then show no success message and must not save.

const IMPORT_STATEMENT = "using { /Fortnite.com/Devices }";

function makeDocument(fsPath = "C:\\Project\\Content\\device.verse"): vscode.TextDocument & { save: jest.Mock } {
    return {
        uri: vscode.Uri.file(fsPath),
        languageId: "verse",
        save: jest.fn().mockResolvedValue(true),
    } as unknown as vscode.TextDocument & { save: jest.Mock };
}

/** activeTextEditor is a read-only binding through a namespace import. */
function setActiveEditor(editor: vscode.TextEditor | undefined): void {
    (vscode.window as { activeTextEditor: vscode.TextEditor | undefined }).activeTextEditor = editor;
}

function makeHandler(importHandlerOverrides: Partial<ImportHandler>): CommandsHandler {
    const importHandler = {
        addImportsToDocument: jest.fn().mockResolvedValue(1),
        organizeImports: jest.fn().mockResolvedValue("applied"),
        extractImportsFromDiagnostics: jest.fn().mockResolvedValue({ paths: [], diagnosticPositionsByPath: new Map(), moduleImports: [] }),
        ...importHandlerOverrides,
    } as unknown as ImportHandler;

    return new CommandsHandler({ importHandler } as unknown as CommandsDependencies);
}

beforeEach(() => {
    jest.clearAllMocks();
});

afterEach(() => {
    setActiveEditor(undefined);
});

/** Every command registerAll registers, with the method it binds, in the order its groups are spread. */
const REGISTERED_COMMANDS: Array<[string, string]> = [
    ["verseAutoImports.addSingleImport", "addSingleImport"],
    ["verseAutoImports.moveImportUp", "moveImportUp"],
    ["verseAutoImports.replaceWithQualifiedName", "replaceWithQualifiedName"],
    ["verseAutoImports.addMissingImportsInProject", "addMissingImportsInProject"],
    ["verseAutoImports.optimizeImports", "optimizeImports"],
    ["verseAutoImports.organizeImportsInDocument", "organizeImportsInDocument"],
    ["verseAutoImports.showStatusMenu", "showStatusMenu"],
    ["verseAutoImports.toggleAutoImport", "toggleAutoImport"],
    ["verseAutoImports.togglePreserveLocations", "togglePreserveLocations"],
    ["verseAutoImports.toggleImportSyntax", "toggleImportSyntax"],
    ["verseAutoImports.togglePathConversionHints", "togglePathConversionHints"],
    ["verseAutoImports.snoozeAutoImport", "snoozeAutoImport"],
    ["verseAutoImports.cancelSnooze", "cancelSnooze"],
    ["verseAutoImports.exportDebugLogs", "exportDebugLogs"],
    ["verseAutoImports.captureDiagnosticsCorpus", "captureDiagnosticsCorpus"],
    ["verseAutoImports.convertToAbsolutePath", "convertToAbsolutePath"],
    ["verseAutoImports.convertAllToAbsolutePath", "convertAllToAbsolutePath"],
    ["verseAutoImports.convertToRelativePath", "convertToRelativePath"],
    ["verseAutoImports.convertAllToRelativePath", "convertAllToRelativePath"],
    ["verseAutoImports.makeModulePublic", "makeModulePublic"],
];

function registeredCommands(): Array<[string, string]> {
    return (vscode.commands.registerCommand as jest.Mock).mock.calls.map(([commandId, handler]) => [commandId, handler.name]);
}

// The integration suite asserts the same ids are registered, but only with an
// extension host running - so nothing in this suite would catch a command lost
// from one of registerAll's group tables, or bound to the wrong method.
describe("CommandsHandler.registerAll", () => {
    it("registers every command id once, in group order", () => {
        const context = { subscriptions: [], extensionMode: vscode.ExtensionMode.Development } as unknown as vscode.ExtensionContext;

        makeHandler({}).registerAll(context);

        expect(registeredCommands().map(([commandId]) => commandId)).toEqual(REGISTERED_COMMANDS.map(([commandId]) => commandId));
    });

    it("binds each id to its own method", () => {
        const context = { subscriptions: [], extensionMode: vscode.ExtensionMode.Development } as unknown as vscode.ExtensionContext;

        makeHandler({}).registerAll(context);

        // bind() names its result "bound <method>", which is the only trace of
        // the original method left on a registered handler.
        expect(registeredCommands()).toEqual(REGISTERED_COMMANDS.map(([commandId, method]) => [commandId, `bound ${method}`]));
    });

    it("hands every registration to the context for disposal", () => {
        const context = { subscriptions: [], extensionMode: vscode.ExtensionMode.Development } as unknown as vscode.ExtensionContext;

        makeHandler({}).registerAll(context);

        expect(context.subscriptions).toHaveLength(REGISTERED_COMMANDS.length);
    });
});

describe("CommandsHandler.registerAll outside development", () => {
    it("leaves out the command for maintainers and keeps the palette from showing it", () => {
        const context = { subscriptions: [], extensionMode: vscode.ExtensionMode.Production } as unknown as vscode.ExtensionContext;

        makeHandler({}).registerAll(context);

        const expected = REGISTERED_COMMANDS.map(([commandId]) => commandId).filter((commandId) => commandId !== "verseAutoImports.captureDiagnosticsCorpus");
        expect(registeredCommands().map(([commandId]) => commandId)).toEqual(expected);
        expect(vscode.commands.executeCommand).toHaveBeenCalledWith("setContext", "verseAutoImports.isDevelopment", false);
    });
});

describe("CommandsHandler failed-edit reasons (#485)", () => {
    const position = { line: 0, character: 8 };
    const REASONS = [
        ["refused", "The edit failed a safety check in Verse Auto Imports. Please report this bug."],
        ["rejected", "The document may have changed or be read-only."],
    ] as const;

    it.each(REASONS)("names a %s edit in each warning", async (failure, reason) => {
        const handler = makeHandler({
            addImportsToDocument: jest.fn().mockResolvedValue(failure),
            moveImportUp: jest.fn().mockResolvedValue(failure),
            organizeImports: jest.fn().mockResolvedValue(failure),
        });

        await handler.addSingleImport(makeDocument(), IMPORT_STATEMENT);
        await handler.moveImportUp(makeDocument(), IMPORT_STATEMENT, position);
        await expect(handler.organizeImportsInDocument(makeDocument())).resolves.toBe(false);

        expect((vscode.window.showWarningMessage as jest.Mock).mock.calls).toEqual([
            [`Could not add import: ${IMPORT_STATEMENT}. ${reason}`],
            [`Could not move import: ${IMPORT_STATEMENT}. ${reason}`],
            [`Could not optimize imports. ${reason}`],
        ]);
        expect(vscode.window.setStatusBarMessage).not.toHaveBeenCalled();
    });
});

describe("CommandsHandler.addSingleImport", () => {
    it("warns and reports no success when the edit is rejected", async () => {
        const handler = makeHandler({ addImportsToDocument: jest.fn().mockResolvedValue("rejected") });

        await handler.addSingleImport(makeDocument(), IMPORT_STATEMENT);

        expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1);
        expect((vscode.window.showWarningMessage as jest.Mock).mock.calls[0][0]).toMatch(/Could not add import/);
        expect(vscode.window.setStatusBarMessage).not.toHaveBeenCalled();
    });

    it("reports success when the edit applies", async () => {
        const handler = makeHandler({ addImportsToDocument: jest.fn().mockResolvedValue(1) });

        await handler.addSingleImport(makeDocument(), IMPORT_STATEMENT);

        expect(vscode.window.setStatusBarMessage).toHaveBeenCalledTimes(1);
        expect((vscode.window.setStatusBarMessage as jest.Mock).mock.calls[0][0]).toBe(`Added import: ${IMPORT_STATEMENT}`);
        expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
    });

    it("does not report an import as added when the document already has it (#537)", async () => {
        const handler = makeHandler({ addImportsToDocument: jest.fn().mockResolvedValue(0) });

        await handler.addSingleImport(makeDocument(), IMPORT_STATEMENT);

        expect((vscode.window.setStatusBarMessage as jest.Mock).mock.calls).toEqual([[`Already imported: ${IMPORT_STATEMENT}`, expect.any(Number)]]);
        expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
    });
});

describe("CommandsHandler.addMissingImportsInProject", () => {
    const UNKNOWN_IDENTIFIER = { message: "Unknown identifier `button_device`." };

    /** Runs the command over the named files, each with the outcome of its import pass. */
    async function run(results: Record<string, Partial<ImportPassResult> | Error>, diagnostics: unknown[] = [UNKNOWN_IDENTIFIER]): Promise<jest.Mock> {
        const importNow = jest.fn().mockImplementation(async (document: vscode.TextDocument) => {
            const result = results[document.uri.fsPath.split("/").pop() ?? ""];
            if (result instanceof Error) {
                throw result;
            }
            return { written: 0, needsChoice: false, ...result };
        });
        (vscode.languages.getDiagnostics as jest.Mock).mockReturnValueOnce(Object.keys(results).map((name) => [vscode.Uri.file(`/Project/Content/${name}`), diagnostics]));
        (vscode.workspace.openTextDocument as jest.Mock).mockImplementation(async (uri: vscode.Uri) => ({ uri }));

        await new CommandsHandler({ diagnosticsHandler: { importNow } } as unknown as CommandsDependencies).addMissingImportsInProject();
        return importNow;
    }

    const statusMessages = () => (vscode.window.setStatusBarMessage as jest.Mock).mock.calls.map(([message]) => message);
    const warnings = () => (vscode.window.showWarningMessage as jest.Mock).mock.calls.map(([message]) => message);

    it("reports the imports and the files that got them", async () => {
        await run({ "a.verse": { written: 2 }, "b.verse": { written: 1 }, "c.verse": { written: 0 } });

        expect(statusMessages()).toEqual(["Added 3 imports to 2 files"]);
        expect(warnings()).toEqual([]);
    });

    it("skips digests, other languages and files without a diagnostic", async () => {
        const importNow = await run({ "Assets.digest.verse": {}, "notes.txt": {} });
        expect(importNow).not.toHaveBeenCalled();

        expect(await run({ "a.verse": {} }, [])).not.toHaveBeenCalled();
        expect(statusMessages()).toEqual(["No imports added", "No imports added"]);
    });

    it("goes on after a failure and gives one warning for each reason", async () => {
        await run({
            "a.verse": { written: 2, failed: { count: 1, reason: "rejected" } },
            "b.verse": new Error("boom"),
            "c.verse": { failed: { count: 1, reason: "refused" } },
            "d.verse": { written: 1 },
        });

        expect(warnings()).toEqual([
            "Could not add imports to 2 files. The document may have changed or be read-only.",
            "Could not add imports to c.verse. The edit failed a safety check in Verse Auto Imports. Please report this bug.",
        ]);
        expect(statusMessages()).toEqual(["Added 3 imports to 2 files"]);
    });

    it("skips a file that cannot be opened, with no warning", async () => {
        (vscode.workspace.openTextDocument as jest.Mock).mockRejectedValueOnce(new Error("file not found"));
        await run({ "deleted.verse": { written: 1 }, "b.verse": { written: 1 } });

        expect(warnings()).toEqual([]);
        expect(statusMessages()).toEqual(["Added 1 import to 1 file"]);
    });

    it("points to the quick fixes when only the user can decide", async () => {
        await run({ "a.verse": { needsChoice: true } });

        expect(statusMessages()).toEqual(["Multiple import options available - use quick fixes (Ctrl+.)"]);
    });

    it("points to the quick fixes also when it added other imports", async () => {
        await run({ "a.verse": { written: 1 }, "b.verse": { needsChoice: true } });

        expect(statusMessages()).toEqual(["Added 1 import to 1 file. Multiple import options available - use quick fixes (Ctrl+.)"]);
    });
});

describe("CommandsHandler.moveImportUp", () => {
    const position = { line: 0, character: 8 };

    it("warns and reports no success when nothing moved", async () => {
        const handler = makeHandler({ moveImportUp: jest.fn().mockResolvedValue("rejected") });

        await handler.moveImportUp(makeDocument(), IMPORT_STATEMENT, position);

        expect((vscode.window.showWarningMessage as jest.Mock).mock.calls[0][0]).toMatch(/Could not move import/);
        expect(vscode.window.setStatusBarMessage).not.toHaveBeenCalled();
    });

    it("reports success when the import moved", async () => {
        const handler = makeHandler({ moveImportUp: jest.fn().mockResolvedValue("applied") });

        await handler.moveImportUp(makeDocument(), IMPORT_STATEMENT, position);

        expect((vscode.window.setStatusBarMessage as jest.Mock).mock.calls[0][0]).toBe(`Moved import up: ${IMPORT_STATEMENT}`);
        expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
    });
});

describe("CommandsHandler.replaceWithQualifiedName", () => {
    const replacement = { identifier: "vector3", qualifiedName: "(/Verse.org/SpatialMath:)vector3", position: { line: 0, character: 2 }, lineText: "V:vector3" };

    it("warns and reports no success when nothing was replaced", async () => {
        const handler = makeHandler({ replaceWithQualifiedName: jest.fn().mockResolvedValue(false) });

        await handler.replaceWithQualifiedName(makeDocument(), replacement);

        expect((vscode.window.showWarningMessage as jest.Mock).mock.calls[0][0]).toMatch(/Could not replace vector3/);
        expect(vscode.window.setStatusBarMessage).not.toHaveBeenCalled();
    });

    it("reports success when the identifier was replaced", async () => {
        const handler = makeHandler({ replaceWithQualifiedName: jest.fn().mockResolvedValue(true) });

        await handler.replaceWithQualifiedName(makeDocument(), replacement);

        expect((vscode.window.setStatusBarMessage as jest.Mock).mock.calls[0][0]).toBe("Replaced vector3 with (/Verse.org/SpatialMath:)vector3");
        expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
    });
});

describe("CommandsHandler.optimizeImports", () => {
    function activateVerseDocument(): vscode.TextDocument & { save: jest.Mock } {
        const document = makeDocument();
        setActiveEditor({ document } as unknown as vscode.TextEditor);
        return document;
    }

    it("warns, does not save, and reports no success when the edit is rejected", async () => {
        const document = activateVerseDocument();
        const handler = makeHandler({ organizeImports: jest.fn().mockResolvedValue("rejected") });

        await handler.optimizeImports();

        expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1);
        expect((vscode.window.showWarningMessage as jest.Mock).mock.calls[0][0]).toMatch(/Could not optimize imports/);
        // Saving here would write the unorganized content back to disk.
        expect(document.save).not.toHaveBeenCalled();
        expect(vscode.window.setStatusBarMessage).not.toHaveBeenCalled();
    });

    it("saves and reports success in the status bar when the edit applies", async () => {
        const document = activateVerseDocument();
        const handler = makeHandler({ organizeImports: jest.fn().mockResolvedValue("applied") });

        await handler.optimizeImports();

        expect(document.save).toHaveBeenCalledTimes(1);
        expect(vscode.window.setStatusBarMessage).toHaveBeenCalledWith("Imports optimized successfully", expect.any(Number));
        expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
        expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
    });

    // Without the positions the organizer can write an added import below the
    // statement that needs it. Tested at both entry points, because the first one
    // hands them on.
    it("hands the organizer the positions the diagnostics were reported at", async () => {
        activateVerseDocument();
        const diagnosticPositionsByPath = new Map([["Features", [{ line: 4, character: 2 }]]]);
        const organizeImports = jest.fn().mockResolvedValue("applied");
        const handler = makeHandler({
            organizeImports,
            extractImportsFromDiagnostics: jest.fn().mockResolvedValue({ paths: ["Features"], diagnosticPositionsByPath, moduleImports: [] }),
        });

        await handler.optimizeImports();

        expect(organizeImports).toHaveBeenCalledTimes(1);
        expect(organizeImports.mock.calls[0][1]).toEqual(["Features"]);
        expect(organizeImports.mock.calls[0][2]).toBe(diagnosticPositionsByPath);
    });
});

// The Organize Imports source action. It must not save, because
// editor.codeActionsOnSave runs it during a save.
describe("CommandsHandler.organizeImportsInDocument", () => {
    it("organizes the document it is given, with the paths the diagnostics report missing", async () => {
        const document = makeDocument();
        const organizeImports = jest.fn().mockResolvedValue("applied");
        const diagnosticPositionsByPath = new Map([["/Fortnite.com/Devices", [{ line: 3, character: 0 }]]]);
        const handler = makeHandler({
            organizeImports,
            extractImportsFromDiagnostics: jest.fn().mockResolvedValue({ paths: ["/Fortnite.com/Devices"], diagnosticPositionsByPath, moduleImports: [] }),
        });

        const applied = await handler.organizeImportsInDocument(document);

        expect(applied).toBe(true);
        expect(organizeImports).toHaveBeenCalledWith(document, ["/Fortnite.com/Devices"], diagnosticPositionsByPath);
    });

    it.each([
        [1, true],
        ["rejected", false],
    ])("writes the imports of modules after the organize, and answers %s with %s", async (written, organized) => {
        const calls: string[] = [];
        const moduleImport = { importStatement: "using { Inner }", moduleChain: ["Outer"] };
        const addImportToModule = jest.fn().mockImplementation(async () => (calls.push("module"), written));
        const handler = makeHandler({
            organizeImports: jest.fn().mockImplementation(async () => (calls.push("organize"), "applied")),
            extractImportsFromDiagnostics: jest.fn().mockResolvedValue({ paths: [], diagnosticPositionsByPath: new Map(), moduleImports: [moduleImport] }),
            addImportToModule,
        });
        const document = makeDocument();

        expect(await handler.organizeImportsInDocument(document)).toBe(organized);

        expect(calls).toEqual(["organize", "module"]);
        expect(addImportToModule).toHaveBeenCalledWith(document, moduleImport);
        expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(organized ? 0 : 1);
    });

    it("writes a quick fix into the module that it names", async () => {
        const addImportToModule = jest.fn().mockResolvedValue(1);
        const handler = makeHandler({ addImportToModule });
        const document = makeDocument();

        await handler.addSingleImport(document, "using { Inner }", { line: 7, character: 0 }, ["Outer"]);

        expect(addImportToModule).toHaveBeenCalledWith(document, { importStatement: "using { Inner }", moduleChain: ["Outer"] });
        expect(vscode.window.setStatusBarMessage).toHaveBeenCalledWith("Added import: using { Inner }", expect.any(Number));
    });

    it("does not save, and does not fall back to the active editor", async () => {
        const active = makeDocument("C:\\Project\\Content\\other.verse");
        setActiveEditor({ document: active } as unknown as vscode.TextEditor);
        const document = makeDocument();
        const organizeImports = jest.fn().mockResolvedValue("applied");
        const handler = makeHandler({ organizeImports });

        await handler.organizeImportsInDocument(document);

        expect(organizeImports).toHaveBeenCalledWith(document, [], new Map());
        expect(document.save).not.toHaveBeenCalled();
        expect(active.save).not.toHaveBeenCalled();
    });

    // VS Code discards what the command returns, so a failure must reach the user
    // from here.
    it("warns the user when the edit does not apply", async () => {
        const handler = makeHandler({ organizeImports: jest.fn().mockResolvedValue("rejected") });

        await expect(handler.organizeImportsInDocument(makeDocument())).resolves.toBe(false);

        expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1);
        expect((vscode.window.showWarningMessage as jest.Mock).mock.calls[0][0]).toMatch(/Could not optimize imports/);
    });

    // codeActionsOnSave runs this as a save participant, and VS Code logs a
    // participant's failure where nobody looks rather than surfacing it.
    it("reports a throw rather than letting it escape into the save", async () => {
        const handler = makeHandler({ organizeImports: jest.fn().mockRejectedValue(new Error("boom")) });

        await expect(handler.organizeImportsInDocument(makeDocument())).resolves.toBe(false);

        expect(vscode.window.showErrorMessage).toHaveBeenCalledTimes(1);
        expect((vscode.window.showErrorMessage as jest.Mock).mock.calls[0][0]).toMatch(/Failed to optimize imports/);
    });

    it("says nothing when the organize succeeds", async () => {
        const handler = makeHandler({ organizeImports: jest.fn().mockResolvedValue("applied") });

        await handler.organizeImportsInDocument(makeDocument());

        expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
        expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
    });
});

const ABSOLUTE_PATH = "/mygame@fortnite.com/mygame/Gadgets/Tools";

function makeConversion(overrides: Partial<ImportConversionResult> = {}): ImportConversionResult {
    return {
        originalImport: "using { Gadgets.Tools }",
        convertedImport: `using { ${ABSOLUTE_PATH} }`,
        moduleName: "Tools",
        isAmbiguous: false,
        ...overrides,
    };
}

const ambiguousConversion = () => makeConversion({ convertedImport: "", isAmbiguous: true, possiblePaths: [ABSOLUTE_PATH] });

/** A handler whose converter answers every conversion with `report`. */
function makeConversionHandler(report: Partial<ConversionReport> = {}, { applied = true, available = true } = {}) {
    const answer = { conversions: [], unchanged: 0, declined: [], ...report };
    const converter = {
        isAvailable: jest.fn().mockReturnValue(available),
        inTurn: jest.fn((_document: vscode.TextDocument, work: () => Promise<unknown>) => work()),
        convertToAbsolutePath: jest.fn().mockResolvedValue(answer),
        convertToRelativePath: jest.fn().mockResolvedValue(answer),
        applyConversion: jest.fn().mockResolvedValue(applied),
    };
    const handler = new CommandsHandler({
        importPathConverter: converter as unknown as ImportPathConverter,
    } as unknown as CommandsDependencies);

    // The commands name their document by its uri, or take the active one.
    const open = (document: vscode.TextDocument): string => {
        setActiveEditor({ document } as vscode.TextEditor);
        (vscode.workspace.openTextDocument as jest.Mock).mockImplementation(async (uri: vscode.Uri) => {
            if (uri.toString() !== document.uri.toString()) throw new Error(`Not open: ${uri}`);
            return document;
        });
        return document.uri.toString();
    };

    return { handler, converter, open };
}

type ConversionCommandCase = [name: string, run: (handler: CommandsHandler, uri: string) => Promise<void>];

const CONVERSION_COMMANDS: ConversionCommandCase[] = [
    ["convertToAbsolutePath", (handler, uri) => handler.convertToAbsolutePath(uri, "using { Gadgets.Tools }", 4)],
    ["convertToRelativePath", (handler, uri) => handler.convertToRelativePath(uri, `using { ${ABSOLUTE_PATH} }`, 4)],
    ["convertAllToAbsolutePath", (handler) => handler.convertAllToAbsolutePath()],
    ["convertAllToRelativePath", (handler) => handler.convertAllToRelativePath()],
];

const statusMessages = () => (vscode.window.setStatusBarMessage as jest.Mock).mock.calls.map(([message]) => message);
const warnings = () => (vscode.window.showWarningMessage as jest.Mock).mock.calls.map(([message]) => message);

describe("CommandsHandler path conversion", () => {
    // clearAllMocks clears calls but not implementations.
    afterEach(() => {
        (vscode.window.showQuickPick as jest.Mock).mockReset();
    });

    it.each(CONVERSION_COMMANDS)("%s does nothing but say so without Epic's extension", async (_name, run) => {
        const { handler, converter, open } = makeConversionHandler({}, { available: false });

        await run(handler, open(makeDocument()));

        expect(warnings()).toEqual(["Path conversion needs Epic's Verse extension, which is not installed or is disabled."]);
        expect(converter.convertToAbsolutePath).not.toHaveBeenCalled();
        expect(converter.convertToRelativePath).not.toHaveBeenCalled();
    });

    it("reports the new path of one import in the status bar", async () => {
        const { handler, converter, open } = makeConversionHandler({ conversions: [makeConversion()] });
        const document = makeDocument();

        await handler.convertToAbsolutePath(open(document), "using { Gadgets.Tools }", 4);

        expect(converter.convertToAbsolutePath).toHaveBeenCalledWith(document, [{ statement: "using { Gadgets.Tools }", line: 4 }]);
        expect(statusMessages()).toEqual([`Using absolute path: using { ${ABSOLUTE_PATH} }`]);
        expect(warnings()).toEqual([]);
    });

    it("warns and reports no path when the edit is refused (#185)", async () => {
        const { handler, open } = makeConversionHandler({ conversions: [makeConversion()] }, { applied: false });

        await handler.convertToAbsolutePath(open(makeDocument()), "using { Gadgets.Tools }", 4);

        expect(warnings()).toEqual(["Could not convert import: using { Gadgets.Tools }. The document may have changed or be read-only."]);
        expect(statusMessages()).toEqual([]);
    });

    it("writes the path that the user picks for an ambiguous import", async () => {
        (vscode.window.showQuickPick as jest.Mock).mockImplementation(async (items: Array<{ path: string }>) => items[0]);
        const conversion = ambiguousConversion();
        const { handler, converter, open } = makeConversionHandler({ conversions: [conversion] });
        const document = makeDocument();

        await handler.convertToAbsolutePath(open(document), "using { Gadgets.Tools }", 4);

        expect(converter.applyConversion).toHaveBeenCalledWith(document, conversion, ABSOLUTE_PATH);
        expect(statusMessages()).toHaveLength(1);
    });

    it.each([
        ["outdated", "Path may be out of date"],
        ["unchecked", "Path could not be verified"],
    ] as const)("says in the pick why a single path is %s", async (doubt, title) => {
        const { handler, open } = makeConversionHandler({ conversions: [{ ...ambiguousConversion(), possiblePaths: [ABSOLUTE_PATH], doubt }] });

        await handler.convertToAbsolutePath(open(makeDocument()), "using { Gadgets.Tools }", 4);

        expect(vscode.window.showQuickPick).toHaveBeenCalledWith([{ label: ABSOLUTE_PATH, path: ABSOLUTE_PATH }], expect.objectContaining({ title }));
    });

    it("writes the conversion in the turn that resolved it", async () => {
        const { handler, converter, open } = makeConversionHandler({ conversions: [makeConversion()] });
        let inTurn = false;
        converter.inTurn.mockImplementation(async (_document, work) => {
            inTurn = true;
            return work().finally(() => (inTurn = false));
        });
        converter.applyConversion.mockImplementation(async () => inTurn);

        open(makeDocument());
        await handler.convertAllToAbsolutePath();

        expect(warnings()).toEqual([]);
        expect(converter.applyConversion).toHaveBeenCalledTimes(1);
    });

    it("gives the reason of a refused conversion to a relative path (#443)", async () => {
        const { handler, open } = makeConversionHandler({ declined: [{ originalImport: `using { ${ABSOLUTE_PATH} }`, reason: "'Tools' is ambiguous here." }] });

        await handler.convertToRelativePath(open(makeDocument()), `using { ${ABSOLUTE_PATH} }`, 4);

        expect(warnings()).toEqual([`Could not convert import: using { ${ABSOLUTE_PATH} }. 'Tools' is ambiguous here.`]);
        expect(statusMessages()).toEqual([]);
    });

    it("says that one import already has the form", async () => {
        const { handler, open } = makeConversionHandler({ unchanged: 1 });

        await handler.convertToRelativePath(open(makeDocument()), "using { Tools }", 4);

        expect(statusMessages()).toEqual(["Import already uses a relative path"]);
    });

    it("counts the results of a whole document apart, and groups the imports that share a reason (#428)", async () => {
        const declined = ["A", "B"].map((name) => ({ originalImport: `using { ${name} }`, reason: "No answer." }));
        const { handler, open } = makeConversionHandler({ conversions: [makeConversion()], unchanged: 3, declined });

        open(makeDocument());
        await handler.convertAllToAbsolutePath();

        expect(warnings()).toEqual(["Import paths: 1 converted, 3 already absolute, 2 not converted. Could not convert imports: using { A }, using { B }. No answer."]);
        expect(statusMessages()).toEqual([]);
    });

    it("reports a whole document in the status bar when nothing was refused", async () => {
        const { handler, open } = makeConversionHandler({ conversions: [makeConversion(), makeConversion()] });

        open(makeDocument());
        await handler.convertAllToRelativePath();

        expect(statusMessages()).toEqual(["Import paths: 2 converted, 0 already relative, 0 not converted"]);
    });

    it.each([
        [0, "No imports to convert"],
        [2, "No imports to convert: 2 already absolute"],
    ])("puts 'nothing to convert' with %i done ones in the status bar (#479)", async (unchanged, message) => {
        const { handler, open } = makeConversionHandler({ unchanged });

        open(makeDocument());
        await handler.convertAllToAbsolutePath();

        expect(statusMessages()).toEqual([message]);
        expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
    });

    it("says nothing when the user dismisses the only pick", async () => {
        (vscode.window.showQuickPick as jest.Mock).mockResolvedValue(undefined);
        const { handler, converter, open } = makeConversionHandler({ conversions: [ambiguousConversion()] });

        open(makeDocument());
        await handler.convertAllToAbsolutePath();

        expect(converter.applyConversion).not.toHaveBeenCalled();
        expect([...statusMessages(), ...warnings()]).toEqual([]);
    });

    it.each([
        ["no file", undefined, "Please open a file to convert its import paths"],
        ["a file of another language", { ...makeDocument(), languageId: "json" }, "Path conversion only works with Verse files"],
    ])("converts nothing with %s in front", async (_name, document, warning) => {
        const { handler, converter } = makeConversionHandler();
        setActiveEditor(document && ({ document } as unknown as vscode.TextEditor));

        await handler.convertAllToAbsolutePath();
        await handler.convertAllToRelativePath();

        expect(warnings()).toEqual([warning, warning]);
        expect(converter.inTurn).not.toHaveBeenCalled();
    });
});

// A failure that only showErrorMessage reports is missing from an exported log.
// Tested at the commands, because that is the path a user takes.
describe("CommandsHandler failure logging", () => {
    /** The default the suite-wide getConfiguration mock returns, restored after each override. */
    const WORKING_CONFIGURATION = {
        get: jest.fn().mockImplementation((_key: string, defaultValue?: unknown) => defaultValue),
        update: jest.fn().mockResolvedValue(undefined),
        // The write target is derived from inspect(), so a configuration stub
        // without it throws before the write is reached.
        inspect: jest.fn().mockReturnValue(undefined),
    };

    let errors: jest.SpyInstance;
    /** Spied only by the exportDebugLogs case, and restored here for all of them. */
    let exportedLogs: jest.SpyInstance | undefined;

    beforeEach(() => {
        errors = jest.spyOn(logger, "error").mockImplementation(() => {});
    });

    // Every restore belongs here rather than at the end of a test body: a
    // failing assertion skips the tail of the body, and clearAllMocks leaves a
    // mockReturnValue in place, so a rejecting configuration or a mocked logger
    // singleton would survive into every later test.
    afterEach(() => {
        errors.mockRestore();
        exportedLogs?.mockRestore();
        exportedLogs = undefined;
        (vscode.workspace.getConfiguration as jest.Mock).mockReturnValue(WORKING_CONFIGURATION);
        (vscode.commands.executeCommand as jest.Mock).mockResolvedValue(undefined);
        (vscode.languages.getDiagnostics as jest.Mock).mockReturnValue([]);
        (vscode.window.showInformationMessage as jest.Mock).mockReset();
    });

    /** Every palette toggle, each of which writes its setting through toggleConfig. */
    const TOGGLE_COMMANDS: Array<[string, (handler: CommandsHandler) => Promise<void>]> = [
        ["toggleAutoImport", (handler) => handler.toggleAutoImport()],
        ["togglePreserveLocations", (handler) => handler.togglePreserveLocations()],
        ["toggleImportSyntax", (handler) => handler.toggleImportSyntax()],
        ["togglePathConversionHints", (handler) => handler.togglePathConversionHints()],
    ];

    describe("a rejected global settings write", () => {
        function rejectConfigurationWrites(): void {
            (vscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
                get: jest.fn().mockReturnValue(false),
                update: jest.fn().mockRejectedValue(new Error("EACCES: settings.json is read-only")),
                inspect: jest.fn().mockReturnValue(undefined),
            });
        }

        function makeToggleHandler(): CommandsHandler {
            return new CommandsHandler({
                statusBarHandler: { updateDisplay: jest.fn() } as unknown as StatusBarHandler,
            } as unknown as CommandsDependencies);
        }

        it.each(TOGGLE_COMMANDS)("%s logs the failure and tells the user, rather than throwing", async (_name, run) => {
            rejectConfigurationWrites();

            await expect(run(makeToggleHandler())).resolves.toBeUndefined();

            expect(errors).toHaveBeenCalledTimes(1);
            expect(errors.mock.calls[0][0]).toBe("CommandsHandler");
            expect(vscode.window.showErrorMessage).toHaveBeenCalledTimes(1);
            expect((vscode.window.showErrorMessage as jest.Mock).mock.calls[0][0]).toMatch(/Action failed: EACCES/);
        });

        it("names the setting it could not write", async () => {
            rejectConfigurationWrites();

            await makeToggleHandler().toggleAutoImport();

            expect(errors.mock.calls[0][1]).toMatch(/general\.autoImport/);
        });
    });

    // logger.exportDebugLogs logs the write itself before rethrowing, so the
    // untraced half is what follows it: opening the file it wrote.
    it("exportDebugLogs logs a failure to open the exported file", async () => {
        const uri = vscode.Uri.file("C:\\Temp\\verseAutoImports_debugLogs.log");
        exportedLogs = jest.spyOn(logger, "exportDebugLogs").mockResolvedValue(uri);
        (vscode.window.showInformationMessage as jest.Mock).mockResolvedValue("Open File");
        (vscode.commands.executeCommand as jest.Mock).mockRejectedValue(new Error("no editor for this file"));

        await new CommandsHandler({} as unknown as CommandsDependencies).exportDebugLogs();

        expect(errors).toHaveBeenCalledTimes(1);
        expect(errors.mock.calls[0][0]).toBe("CommandsHandler");
        expect(vscode.window.showErrorMessage).toHaveBeenCalledTimes(1);
    });

    it("captureDiagnosticsCorpus logs the failure it reports", async () => {
        (vscode.languages.getDiagnostics as jest.Mock).mockImplementation(() => {
            throw new Error("diagnostics unavailable");
        });

        await new CommandsHandler({} as unknown as CommandsDependencies).captureDiagnosticsCorpus();

        expect(errors).toHaveBeenCalledTimes(1);
        expect(errors.mock.calls[0][0]).toBe("CommandsHandler");
        expect(vscode.window.showErrorMessage).toHaveBeenCalledTimes(1);
        expect((vscode.window.showErrorMessage as jest.Mock).mock.calls[0][0]).toMatch(/Failed to capture diagnostics/);
    });

    describe("makeModulePublic", () => {
        const REQUEST = {
            targetPath: "/mygame@fortnite.com/mygame/Gadgets/Tools",
            importerPath: "/mygame@fortnite.com/mygame/Scripts",
            moduleName: "Tools",
        };

        /**
         * Without the document the writer takes the first workspace folder, and no
         * other test in the chain fails.
         */
        it("forwards the document the quick fix named to the writer", async () => {
            const makeModulePublic = jest.fn().mockResolvedValue(undefined);
            const handler = new CommandsHandler({ moduleVisibilityWriter: { makeModulePublic } } as unknown as CommandsDependencies);
            const source = vscode.Uri.file("/second/Content/Scripts/main.verse");

            await handler.makeModulePublic(REQUEST, source);

            expect(makeModulePublic).toHaveBeenCalledWith(REQUEST, source);
        });
    });
});
