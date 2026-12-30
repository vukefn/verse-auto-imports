import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { CommandsHandler, CommandsDependencies } from "../commands";
import { StatusBarHandler } from "../ui";
import { DiagnosticsHandler } from "../diagnostics";
import { ImportHandler, ImportCodeActionProvider, ImportCodeLensProvider, ImportDocumentEditor, ImportFormatter, ImportPathConverter } from "../imports";
import type { ProjectPathHandler } from "../project";
import { RESOURCE_SCOPED } from "../utils";

/**
 * A setting must be read for the folder of the file, and written to the level that
 * already overrides it. Tested at the entry points a user reaches, because the
 * settings module can be correct while its caller passes no resource.
 */

const getConfiguration = vscode.workspace.getConfiguration as unknown as jest.Mock;

/** The resource every read below is expected to be scoped to. */
const DOCUMENT_PATH = "C:\\Project\\Content\\Scripts\\device.verse";

function makeDocument(text = "using { /Fortnite.com/Devices }\r\n"): vscode.TextDocument {
    return {
        getText: () => text,
        uri: vscode.Uri.file(DOCUMENT_PATH),
        fileName: DOCUMENT_PATH,
        languageId: "verse",
    } as unknown as vscode.TextDocument;
}

/** Every resource getConfiguration was asked for, in call order. */
function scopesAskedFor(): unknown[] {
    return getConfiguration.mock.calls.filter((call) => call[0] === "verseAutoImports").map((call) => call[1]);
}

describe("every contributed setting declares a scope", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8"));
    const registered: Record<string, { scope?: string }> = manifest.contributes.configuration.properties;

    // An undeclared scope silently defaults to window, so a setting added without
    // one fails here.
    it("names a scope on every one, so none defaults to window by accident", () => {
        const undeclared = Object.keys(registered).filter((key) => !registered[key].scope);

        expect(undeclared).toEqual([]);
    });

    it("uses only the two scopes this extension has decided between", () => {
        const used = [...new Set(Object.values(registered).map((property) => property.scope))].sort();

        expect(used).toEqual(["resource", "window"]);
    });

    // The write path decides by RESOURCE_SCOPED whether a workspace folder may hold
    // a setting, and the manifest is the source of truth.
    it("keeps RESOURCE_SCOPED in step with the scopes the manifest declares", () => {
        const declared = Object.keys(registered)
            .filter((key) => registered[key].scope === "resource")
            .map((key) => key.replace("verseAutoImports.", ""))
            .sort();

        expect(declared).toEqual([...RESOURCE_SCOPED].sort());
    });
});

describe("reads are scoped to the document they decide about", () => {
    afterEach(() => {
        getConfiguration.mockClear();
    });

    it("provideCodeActions asks for the edited document's configuration", async () => {
        const importHandler = { extractImportSuggestions: jest.fn().mockResolvedValue([]) } as unknown as ImportHandler;
        const provider = new ImportCodeActionProvider(importHandler);

        await provider.provideCodeActions(
            makeDocument(),
            {} as unknown as vscode.Range,
            { diagnostics: [{ message: "Unknown identifier `button_device`", range: { start: { line: 7 } } }] } as unknown as vscode.CodeActionContext,
            {} as unknown as vscode.CancellationToken,
        );

        expect(scopesAskedFor()).toContainEqual(vscode.Uri.file(DOCUMENT_PATH));
    });

    it("provideCodeLenses asks for the lensed document's configuration", async () => {
        const provider = new ImportCodeLensProvider(new ImportPathConverter({} as ProjectPathHandler));

        await provider.provideCodeLenses(makeDocument(), {} as vscode.CancellationToken);

        expect(scopesAskedFor()).toContainEqual(vscode.Uri.file(DOCUMENT_PATH));
    });

    // These four decide the text written into the user's file.
    it.each([
        ["addImportsToDocument", (editor: ImportDocumentEditor, document: vscode.TextDocument) => editor.addImportsToDocument(document, ["using { /Fortnite.com/Devices }"])],
        ["organizeImports", (editor: ImportDocumentEditor, document: vscode.TextDocument) => editor.organizeImports(document, [])],
        ["computeEmptyLinesAfterImportsEdits", async (editor: ImportDocumentEditor, document: vscode.TextDocument) => void editor.computeEmptyLinesAfterImportsEdits(document)],
    ])("%s asks for the edited document's configuration", async (_name, run) => {
        const editor = new ImportDocumentEditor(new ImportFormatter());

        await run(editor, makeDocument());

        expect(scopesAskedFor()).toContainEqual(vscode.Uri.file(DOCUMENT_PATH));
    });

    // The debounce callback reads the setting again when its timer fires, and that
    // read decides.
    it("the debounce callback asks for the diagnosed document's configuration", async () => {
        jest.useFakeTimers();
        (vscode.languages.getDiagnostics as jest.Mock).mockReturnValue([{ message: "Unknown identifier `button_device`.", range: { start: { line: 7 } } }]);

        try {
            const importHandler = {
                extractImportSuggestions: jest.fn().mockResolvedValue([]),
                addImportsToDocument: jest.fn().mockResolvedValue(1),
            } as unknown as ImportHandler;
            const handler = new DiagnosticsHandler(importHandler, () => false);
            handler.setDelay(10);

            await handler.handle(makeDocument());
            await jest.advanceTimersByTimeAsync(10);

            expect(scopesAskedFor()).toContainEqual(vscode.Uri.file(DOCUMENT_PATH));
        } finally {
            jest.clearAllTimers();
            jest.useRealTimers();
            (vscode.languages.getDiagnostics as jest.Mock).mockReturnValue([]);
        }
    });
});

describe("a toggle writes where the override already lives", () => {
    /** A configuration whose inspect() reports the workspace holding the value. */
    function overriddenAtWorkspace(): { update: jest.Mock } {
        const config = {
            get: jest.fn().mockReturnValue(false),
            update: jest.fn().mockResolvedValue(undefined),
            inspect: jest.fn().mockReturnValue({ key: "verseAutoImports.general.autoImport", workspaceValue: false }),
        };
        getConfiguration.mockReturnValue(config);
        return config;
    }

    afterEach(() => {
        getConfiguration.mockReset();
        getConfiguration.mockReturnValue({
            get: jest.fn().mockImplementation((_key: string, defaultValue?: unknown) => defaultValue),
            update: jest.fn().mockResolvedValue(undefined),
            inspect: jest.fn().mockReturnValue(undefined),
        });
    });

    // A write to user settings below a workspace value would change nothing that
    // the user sees.
    it("toggleAutoImport writes to the workspace, not over it into user settings", async () => {
        const config = overriddenAtWorkspace();
        const handler = new CommandsHandler({
            statusBarHandler: { updateDisplay: jest.fn() } as unknown as StatusBarHandler,
        } as unknown as CommandsDependencies);

        await handler.toggleAutoImport();

        expect(config.update).toHaveBeenCalledWith("general.autoImport", true, vscode.ConfigurationTarget.Workspace);
    });

    it("resolves the toggle against the file the user is editing", async () => {
        overriddenAtWorkspace();
        const uri = vscode.Uri.file(DOCUMENT_PATH);
        (vscode.window as { activeTextEditor?: unknown }).activeTextEditor = { document: { uri } };

        try {
            await new CommandsHandler({
                statusBarHandler: { updateDisplay: jest.fn() } as unknown as StatusBarHandler,
            } as unknown as CommandsDependencies).toggleAutoImport();

            expect(scopesAskedFor()).toContainEqual(uri);
        } finally {
            (vscode.window as { activeTextEditor?: unknown }).activeTextEditor = undefined;
        }
    });
});

// A row runs the command and does not write the setting itself, so that the value
// is read at the click.
describe("the status menu drives its toggles through the registered commands", () => {
    /** Every command id CommandsHandler registers, taken from the real registration. */
    function registeredCommandIds(): string[] {
        const register = vscode.commands.registerCommand as jest.Mock;
        register.mockClear();

        new CommandsHandler({
            statusBarHandler: { updateDisplay: jest.fn() } as unknown as StatusBarHandler,
        } as unknown as CommandsDependencies).registerAll({ subscriptions: [] } as unknown as vscode.ExtensionContext);

        return register.mock.calls.map((call) => call[0] as string);
    }

    afterEach(() => {
        jest.clearAllMocks();
        getConfiguration.mockReturnValue({
            get: jest.fn().mockImplementation((_key: string, defaultValue?: unknown) => defaultValue),
            update: jest.fn().mockResolvedValue(undefined),
            inspect: jest.fn().mockReturnValue(undefined),
        });
    });

    /** Opens the menu, picks the row whose label contains `label`, and runs it. */
    async function pickMenuRow(label: string): Promise<{ update: jest.Mock }> {
        const config = {
            get: jest.fn().mockImplementation((_key: string, defaultValue?: unknown) => defaultValue),
            update: jest.fn().mockResolvedValue(undefined),
            inspect: jest.fn().mockReturnValue(undefined),
        };
        getConfiguration.mockReturnValue(config);

        new StatusBarHandler().showMenu();
        await (vscode.window.createQuickPick as jest.Mock).mock.results[0].value.accept(label);
        return config;
    }

    // Each row's label paired with the command it must run.
    const DELEGATED_ROWS: Array<[string, string]> = [
        ["Auto Import", "verseAutoImports.toggleAutoImport"],
        ["Preserve Import Locations", "verseAutoImports.togglePreserveLocations"],
        ["Dot Syntax", "verseAutoImports.toggleImportSyntax"],
        ["Path Conversion Helper", "verseAutoImports.toggleFullPathCodeLens"],
    ];

    it.each(DELEGATED_ROWS)("the %s row invokes its command and writes nothing itself", async (label, command) => {
        const config = await pickMenuRow(label);

        expect(vscode.commands.executeCommand).toHaveBeenCalledWith(command);
        expect(config.update).not.toHaveBeenCalled();
    });

    it("dispatches only commands that are actually registered", () => {
        const registered = registeredCommandIds();

        expect(registered).toEqual(expect.arrayContaining(DELEGATED_ROWS.map(([, command]) => command)));
    });
});
