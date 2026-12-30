import * as vscode from "vscode";
import { DiagnosticsHandler } from "../diagnostics";
import { activate } from "../extension";

/**
 * Which files activate() hands to the debounce, for the diagnostics that arrive and
 * for the ones that are already reported when auto-import starts to cover a file.
 */

const AUTO_IMPORT = "general.autoImport";
const SCOPE = "general.autoImportScope";
const FOLDER_A = vscode.Uri.file("/a/one.verse");
const FOLDER_B = vscode.Uri.file("/b/two.verse");
const CLOSED = vscode.Uri.file("/b/closed.verse");
const CLEAN = vscode.Uri.file("/b/clean.verse");
const SNOOZE_MS = 5 * 60000;

const getConfiguration = vscode.workspace.getConfiguration as jest.Mock;
const mocks = [
    getConfiguration,
    vscode.workspace.openTextDocument as unknown as jest.Mock,
    vscode.languages.getDiagnostics as unknown as jest.Mock,
    vscode.languages.onDidChangeDiagnostics as unknown as jest.Mock,
    vscode.workspace.onDidChangeConfiguration as unknown as jest.Mock,
];
const originals = mocks.map((mock) => mock.getMockImplementation());

let windowValues: Record<string, unknown>;
/** The values of general.autoImport by top folder, over the one of the window. */
let folderValues: Record<string, boolean>;
let handled: string[];
let configurationListeners: ((event: unknown) => unknown)[];
let context: { subscriptions: { dispose(): unknown }[] };

const folderOf = (uri: vscode.Uri) => uri.fsPath.split("/")[1];
const autoImportFor = (uri?: vscode.Uri) => (uri && folderValues[folderOf(uri)]) ?? windowValues[AUTO_IMPORT] ?? true;

async function settle(): Promise<void> {
    for (let turn = 0; turn < 50; turn++) {
        await Promise.resolve();
    }
}

async function report(...uris: vscode.Uri[]): Promise<void> {
    (vscode.languages.onDidChangeDiagnostics as jest.Mock).mock.calls.forEach(([listener]) => listener({ uris }));
    await settle();
}

/** Runs `change`, then tells the listeners about it. As in VS Code, a file is affected only when its own value changed. */
async function changeSettings(key: string, change: () => void): Promise<void> {
    const files = [FOLDER_A, FOLDER_B, CLOSED, CLEAN, ...(vscode.workspace.workspaceFolders ?? []).map(({ uri }) => uri)];
    const before = files.map(autoImportFor);
    change();
    const affected = files.filter((uri, index) => autoImportFor(uri) !== before[index]).map(String);
    const affectsConfiguration = (section: string, uri?: vscode.Uri) =>
        `verseAutoImports.${key}.`.startsWith(`${section}.`) && (key !== AUTO_IMPORT || uri === undefined || affected.includes(uri.toString()));
    configurationListeners.forEach((listener) => listener({ affectsConfiguration }));
    await settle();
}

async function runCommand(id: string): Promise<void> {
    const call = (vscode.commands.registerCommand as jest.Mock).mock.calls.find(([name]) => name === id);
    await call[1]();
    await settle();
}

function start(): void {
    activate(context as unknown as vscode.ExtensionContext);
}

beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    windowValues = {};
    folderValues = {};
    handled = [];
    configurationListeners = [];
    context = {
        subscriptions: [],
        workspaceState: { get: jest.fn(), update: jest.fn().mockResolvedValue(undefined), keys: jest.fn().mockReturnValue([]) },
    } as unknown as typeof context;

    getConfiguration.mockImplementation((_section: string, uri?: vscode.Uri) => ({
        get: (key: string, fallback?: unknown) => (key === AUTO_IMPORT ? autoImportFor(uri) : (windowValues[key] ?? fallback)),
        inspect: () => undefined,
        update: jest.fn().mockResolvedValue(undefined),
    }));
    (vscode.workspace.onDidChangeConfiguration as jest.Mock).mockImplementation((listener) => {
        configurationListeners.push(listener);
        return { dispose: jest.fn() };
    });
    (vscode.workspace.openTextDocument as jest.Mock).mockImplementation(async (uri: vscode.Uri) => ({ uri, languageId: "verse" }));
    const reported = [FOLDER_A, FOLDER_B, CLOSED];
    (vscode.languages.getDiagnostics as jest.Mock).mockImplementation((uri?: vscode.Uri) =>
        uri ? (reported.some((file) => file.toString() === uri.toString()) ? [{}] : []) : [...reported.map((file) => [file, [{}]]), [CLEAN, []]],
    );
    jest.spyOn(DiagnosticsHandler.prototype, "handle").mockImplementation(async (document) => {
        handled.push(document.uri.fsPath);
    });

    const tabs = [FOLDER_A, FOLDER_B, CLEAN].map((uri) => ({ input: new vscode.TabInputText(uri) }));
    (vscode.window.tabGroups as unknown as { all: unknown }).all = [{ tabs }];
    (vscode.window as { activeTextEditor: unknown }).activeTextEditor = { document: { uri: FOLDER_A } };
});

afterEach(() => {
    context.subscriptions.forEach((subscription) => subscription.dispose());
    jest.restoreAllMocks();
    mocks.forEach((mock, index) => mock.mockImplementation(originals[index]));
    (vscode.window.tabGroups as unknown as { all: unknown }).all = [];
    (vscode.window as { activeTextEditor: unknown }).activeTextEditor = undefined;
    (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = undefined;
    jest.clearAllTimers();
    jest.useRealTimers();
});

describe("general.autoImport of a workspace folder", () => {
    it.each([
        { window: false, folder: true, expected: [FOLDER_A.fsPath] },
        { window: true, folder: false, expected: [FOLDER_B.fsPath] },
    ])("wins with $folder over $window for the workspace", async ({ window, folder, expected }) => {
        windowValues[AUTO_IMPORT] = window;
        folderValues.a = folder;
        start();

        await report(FOLDER_A, FOLDER_B);

        expect(handled).toEqual(expected);
    });
});

describe("the errors that are already reported", () => {
    const open = [FOLDER_A.fsPath, FOLDER_B.fsPath];

    it("are imported in the files in scope when auto-import comes on", async () => {
        windowValues[AUTO_IMPORT] = false;
        start();

        await changeSettings(AUTO_IMPORT, () => (windowValues[AUTO_IMPORT] = true));

        expect(handled).toEqual(open);
    });

    it("are imported only in the folder that turns auto-import on", async () => {
        windowValues[AUTO_IMPORT] = false;
        start();

        await changeSettings(AUTO_IMPORT, () => (folderValues.b = true));

        expect(handled).toEqual([FOLDER_B.fsPath]);
    });

    it("stay when a folder turns auto-import off, also in the other folders", async () => {
        start();

        await changeSettings(AUTO_IMPORT, () => (folderValues.b = false));

        expect(handled).toEqual([]);
    });

    it("are imported when a snooze is cancelled", async () => {
        start();
        await runCommand("verseAutoImports.snoozeAutoImport");
        expect(handled).toEqual([]);

        await runCommand("verseAutoImports.cancelSnooze");

        expect(handled).toEqual(open);
    });

    it("are imported when a snooze runs out", async () => {
        start();
        await runCommand("verseAutoImports.snoozeAutoImport");

        jest.advanceTimersByTime(SNOOZE_MS);
        await settle();

        expect(handled).toEqual(open);
    });

    // The snooze holds for every folder, so its end concerns all of them.
    it("are imported in every folder when turning one on cancels a snooze", async () => {
        folderValues.a = false;
        start();
        await runCommand("verseAutoImports.snoozeAutoImport");

        await changeSettings(AUTO_IMPORT, () => (folderValues.a = true));

        expect(new Set(handled)).toEqual(new Set(open));
    });

    // The Settings editor is no text editor.
    it.each([
        { value: false, snoozed: "keeps", expected: [] },
        { value: true, snoozed: "ends", expected: open },
    ])("follow a snooze that $snoozed when a folder goes to $value in the Settings editor", async ({ value, expected }) => {
        (vscode.window as { activeTextEditor: unknown }).activeTextEditor = undefined;
        (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = ["/a", "/b"].map((path, index) => ({ uri: vscode.Uri.file(path), name: path, index }));
        folderValues.b = !value;
        start();
        await runCommand("verseAutoImports.snoozeAutoImport");

        await changeSettings(AUTO_IMPORT, () => (folderValues.b = value));

        expect(new Set(handled)).toEqual(new Set(expected));
    });

    it("stay when a snooze starts again, or when there is none to cancel", async () => {
        start();
        await runCommand("verseAutoImports.cancelSnooze");
        await runCommand("verseAutoImports.snoozeAutoImport");
        await runCommand("verseAutoImports.snoozeAutoImport");

        expect(handled).toEqual([]);
    });

    it.each([
        { from: "activeFile", to: "openFiles", expected: [FOLDER_B.fsPath] },
        { from: "openFiles", to: "allFiles", expected: [CLOSED.fsPath] },
        { from: "activeFile", to: "allFiles", expected: [FOLDER_B.fsPath, CLOSED.fsPath] },
        { from: "allFiles", to: "openFiles", expected: [] },
    ])("are imported in the files that the scope gains from $from to $to", async ({ from, to, expected }) => {
        windowValues[SCOPE] = from;
        start();

        await changeSettings(SCOPE, () => (windowValues[SCOPE] = to));

        expect(handled).toEqual(expected);
    });

    it("stay when another setting changes", async () => {
        start();

        await changeSettings("general.autoImportDebounceDelay", () => (windowValues["general.autoImportDebounceDelay"] = 10));

        expect(handled).toEqual([]);
    });
});
