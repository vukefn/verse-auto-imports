import * as vscode from "vscode";
import { DiagnosticsHandler } from "../DiagnosticsHandler";
import { ImportHandler } from "../../imports";

describe("DiagnosticsHandler.shouldProcessUri", () => {
    const fileUri = (fsPath: string) => ({ scheme: "file", fsPath });

    it("accepts a regular .verse file", () => {
        expect(DiagnosticsHandler.shouldProcessUri(fileUri("C:\\Project\\Content\\Scripts\\device.verse"))).toBe(true);
        expect(DiagnosticsHandler.shouldProcessUri(fileUri("/home/user/Content/device.verse"))).toBe(true);
    });

    it("rejects VS Code internal document schemes", () => {
        // Replace-preview buffers appear in diagnostics events while an edit
        // preview is in flight; opening them throws.
        expect(DiagnosticsHandler.shouldProcessUri({ scheme: "private", fsPath: "/replacePreview" })).toBe(false);
        expect(DiagnosticsHandler.shouldProcessUri({ scheme: "git", fsPath: "/repo/file.verse" })).toBe(false);
        expect(DiagnosticsHandler.shouldProcessUri({ scheme: "output", fsPath: "extension-output" })).toBe(false);
        expect(DiagnosticsHandler.shouldProcessUri({ scheme: "untitled", fsPath: "Untitled-1" })).toBe(false);
    });

    it("rejects Epic's generated digest files", () => {
        // Digest files carry permanent LSP errors in a UEFN workspace and are
        // read-only reference material; the extension must never process them.
        expect(DiagnosticsHandler.shouldProcessUri(fileUri("C:\\VerseProject\\Fortnite\\Fortnite.digest.verse"))).toBe(false);
        expect(DiagnosticsHandler.shouldProcessUri(fileUri("C:\\VerseProject\\P-Assets\\Assets.digest.verse"))).toBe(false);
    });

    it("rejects non-verse files", () => {
        expect(DiagnosticsHandler.shouldProcessUri(fileUri("C:\\Project\\Content\\readme.md"))).toBe(false);
        expect(DiagnosticsHandler.shouldProcessUri(fileUri("C:\\Project\\project.uefnproject"))).toBe(false);
    });

    it("is case-insensitive about the extension", () => {
        expect(DiagnosticsHandler.shouldProcessUri(fileUri("C:\\Project\\Device.VERSE"))).toBe(true);
        expect(DiagnosticsHandler.shouldProcessUri(fileUri("C:\\Project\\Assets.DIGEST.verse"))).toBe(false);
    });
});

describe("DiagnosticsHandler.isUriInScope", () => {
    // Built through the shared mock so the uris stringify the way the gate
    // compares them; a plain object literal would compare "[object Object]"
    // against itself and pass whatever the scope said.
    const active = vscode.Uri.file("C:\\Project\\Content\\active.verse");
    const openBackground = vscode.Uri.file("C:\\Project\\Content\\background.verse");
    const neverOpened = vscode.Uri.file("C:\\Project\\Content\\untouched.verse");

    const visibility = {
        openUris: [active.toString(), openBackground.toString()],
        activeUri: active.toString(),
    };

    it("accepts every uri under allFiles", () => {
        expect(DiagnosticsHandler.isUriInScope(neverOpened, "allFiles", visibility)).toBe(true);
        expect(DiagnosticsHandler.isUriInScope(openBackground, "allFiles", visibility)).toBe(true);
    });

    it("under openFiles accepts open documents and rejects one the user never opened", () => {
        expect(DiagnosticsHandler.isUriInScope(active, "openFiles", visibility)).toBe(true);
        expect(DiagnosticsHandler.isUriInScope(openBackground, "openFiles", visibility)).toBe(true);
        // The reported defect: the Verse LSP publishes diagnostics project-wide,
        // so this file would otherwise be opened and edited in the background.
        expect(DiagnosticsHandler.isUriInScope(neverOpened, "openFiles", visibility)).toBe(false);
    });

    it("under activeFile accepts only the focused editor", () => {
        expect(DiagnosticsHandler.isUriInScope(active, "activeFile", visibility)).toBe(true);
        expect(DiagnosticsHandler.isUriInScope(openBackground, "activeFile", visibility)).toBe(false);
        expect(DiagnosticsHandler.isUriInScope(neverOpened, "activeFile", visibility)).toBe(false);
    });

    it("rejects everything under activeFile when no editor has focus", () => {
        // activeTextEditor is undefined when the active tab is not a text
        // editor at all - the settings UI, a webview, an image preview - or
        // when nothing is open. Focusing a panel does not clear it: the API
        // keeps the editor whose input changed most recently.
        const noFocus = { openUris: visibility.openUris, activeUri: undefined };
        expect(DiagnosticsHandler.isUriInScope(active, "activeFile", noFocus)).toBe(false);
    });

    it("under openFiles admits the active document even when no tab reports it", () => {
        // The API gives no input for some kinds of tab, so openUris can miss
        // the focused file. openFiles is the looser setting; it must never
        // reject what activeFile would accept.
        const inUnknownTab = { openUris: [], activeUri: active.toString() };
        expect(DiagnosticsHandler.isUriInScope(active, "openFiles", inUnknownTab)).toBe(true);
        expect(DiagnosticsHandler.isUriInScope(active, "activeFile", inUnknownTab)).toBe(true);
    });

    it("matches a uri that differs from the open one only in case", () => {
        const respelled = (uri: vscode.Uri) => ({ toString: () => uri.toString().replace("Project", "project") });
        expect(DiagnosticsHandler.isUriInScope(respelled(active), "activeFile", visibility)).toBe(true);
        expect(DiagnosticsHandler.isUriInScope(respelled(openBackground), "openFiles", visibility)).toBe(true);
        expect(DiagnosticsHandler.isUriInScope(respelled(neverOpened), "openFiles", visibility)).toBe(false);
    });

    it("keeps activeFile a strict subset of openFiles", () => {
        // The property the case above protects, stated directly: anything
        // activeFile accepts, openFiles accepts too.
        for (const uri of [active, openBackground, neverOpened]) {
            if (DiagnosticsHandler.isUriInScope(uri, "activeFile", visibility)) {
                expect(DiagnosticsHandler.isUriInScope(uri, "openFiles", visibility)).toBe(true);
            }
        }
    });

    it("reports which scopes restrict anything", () => {
        expect(DiagnosticsHandler.scopeRestrictsDocuments("openFiles")).toBe(true);
        expect(DiagnosticsHandler.scopeRestrictsDocuments("activeFile")).toBe(true);
        // The callers skip building a visibility snapshot when this is false,
        // so it must agree with isUriInScope's own pass-everything branch.
        expect(DiagnosticsHandler.scopeRestrictsDocuments("allFiles")).toBe(false);
        expect(DiagnosticsHandler.scopeRestrictsDocuments("activefile")).toBe(true);
    });

    it.each(["activefile", ""])("falls back to openFiles for the unrecognized scope '%s'", (scope) => {
        expect(DiagnosticsHandler.isUriInScope(neverOpened, scope, visibility)).toBe(false);
        expect(DiagnosticsHandler.isUriInScope(openBackground, scope, visibility)).toBe(true);
    });

    it("distinguishes uris that share an fsPath but differ in scheme", () => {
        // Comparing by fsPath would let a git: or private: uri for an open
        // file pass the gate; shouldProcessUri rejects those first, so this
        // guards the gate against being reused without it.
        const gitUri = { toString: () => `git:${active.toString()}` };
        expect(DiagnosticsHandler.isUriInScope(gitUri, "openFiles", visibility)).toBe(false);
    });
});

const DELAY_MS = 10;

function makeImportHandler(): ImportHandler {
    return {
        extractImportSuggestions: jest.fn().mockResolvedValue([{ importStatement: "using { /Fortnite.com/Devices }", confidence: "high" }]),
        // The number of imports written; the handler reads it to decide between
        // the success status message, a warning (a failure) and silence (0).
        addImportsToDocument: jest.fn().mockResolvedValue(1),
    } as unknown as ImportHandler;
}

/**
 * Builds the uri with the shared vscode mock, whose Uri carries a per-path
 * toString(); DiagnosticsHandler keys its debounce state on it. A uri that
 * stringifies the same for every path would collapse them all onto one key and
 * hide the very collision the tests below exist to catch.
 */
function makeDocument(fsPath = "/Project/Content/device.verse"): vscode.TextDocument {
    return { uri: vscode.Uri.file(fsPath), languageId: "verse" } as unknown as vscode.TextDocument;
}

describe("DiagnosticsHandler open files", () => {
    const uri = (name: string) => vscode.Uri.file(`/Project/Content/${name}`);
    const openTabs = (...inputs: unknown[]) => {
        (vscode.window.tabGroups as unknown as { all: unknown }).all = [{ tabs: inputs.map((input) => ({ input })) }];
    };
    const useScope = (scope: string) => (vscode.workspace.getConfiguration as jest.Mock).mockReturnValueOnce({ get: () => scope });

    afterEach(() => openTabs());

    it("collects the text tabs and both sides of a diff editor", () => {
        openTabs(new vscode.TabInputText(uri("a.verse")), new vscode.TabInputTextDiff(uri("old.verse"), uri("new.verse")), undefined);

        expect(DiagnosticsHandler.openFiles()).toEqual({ openUris: ["a.verse", "old.verse", "new.verse"].map((name) => uri(name).toString()), activeUri: undefined });
    });

    it.each([
        ["openFiles", false],
        ["activeFile", false],
        ["allFiles", true],
    ])("under %s, a file that was closed is still editable: %s", (scope, editable) => {
        useScope(scope);
        expect(DiagnosticsHandler.isStillEditable(uri("a.verse"))).toBe(editable);
    });

    it.each(["openFiles", "activeFile"])("under %s, an open file without the focus is still editable", (scope) => {
        openTabs(new vscode.TabInputText(uri("a.verse")));
        useScope(scope);
        expect(DiagnosticsHandler.isStillEditable(uri("a.verse"))).toBe(true);
    });
});

describe("DiagnosticsHandler auto-import suppression", () => {
    beforeEach(() => {
        jest.useFakeTimers();
        (vscode.languages.getDiagnostics as jest.Mock).mockReturnValue([{ message: "Unknown identifier `button_device`.", range: { start: { line: 7 } } }]);
    });

    afterEach(() => {
        jest.clearAllTimers();
        jest.useRealTimers();
        jest.clearAllMocks();
    });

    it("auto-imports when nothing suppresses it", async () => {
        const importHandler = makeImportHandler();
        const handler = new DiagnosticsHandler(vscode.window.createOutputChannel("test"), importHandler, () => false);
        handler.setDelay(DELAY_MS);

        await handler.handle(makeDocument());
        await jest.advanceTimersByTimeAsync(DELAY_MS);

        expect(importHandler.addImportsToDocument).toHaveBeenCalledTimes(1);
    });

    it("imports for the other diagnostics when one fails (#535)", async () => {
        const importHandler = makeImportHandler();
        (importHandler.extractImportSuggestions as jest.Mock).mockRejectedValueOnce(new Error("extraction failed"));
        (vscode.languages.getDiagnostics as jest.Mock).mockReturnValue([
            { message: "Unknown identifier `toString`.", range: { start: { line: 3 } } },
            { message: "Unknown identifier `button_device`.", range: { start: { line: 7 } } },
        ]);
        const handler = new DiagnosticsHandler(vscode.window.createOutputChannel("test"), importHandler, () => false);
        handler.setDelay(DELAY_MS);

        await handler.handle(makeDocument());
        await jest.advanceTimersByTimeAsync(DELAY_MS);

        expect((importHandler.addImportsToDocument as jest.Mock).mock.calls[0][1]).toEqual(["using { /Fortnite.com/Devices }"]);
    });

    it("imports the configured suggestion of several under the quickfix strategy (#535)", async () => {
        const importHandler = makeImportHandler();
        (importHandler.extractImportSuggestions as jest.Mock).mockResolvedValue([
            { importStatement: "using { /UnrealEngine.com/Temporary/SpatialMath }", source: "error_message", confidence: "high", isConfigured: true },
            { importStatement: "using { /Verse.org/SpatialMath }", source: "error_message", confidence: "high" },
        ]);
        const handler = new DiagnosticsHandler(vscode.window.createOutputChannel("test"), importHandler, () => false);
        handler.setDelay(DELAY_MS);

        await handler.handle(makeDocument());
        await jest.advanceTimersByTimeAsync(DELAY_MS);

        expect((importHandler.addImportsToDocument as jest.Mock).mock.calls[0][1]).toEqual(["using { /UnrealEngine.com/Temporary/SpatialMath }"]);
    });

    // Regression: the debounce timer re-reads the auto-import decision when it
    // fires, so a snooze started while a timer is already pending suppresses
    // that import too. Gating only where the timer is scheduled left a window
    // of one debounce delay (3s by default) in which a snooze was ignored.
    it("does not auto-import when a snooze starts after the timer is scheduled", async () => {
        const importHandler = makeImportHandler();
        let snoozed = false;
        const handler = new DiagnosticsHandler(vscode.window.createOutputChannel("test"), importHandler, () => snoozed);
        handler.setDelay(DELAY_MS);

        await handler.handle(makeDocument());
        snoozed = true;
        await jest.advanceTimersByTimeAsync(DELAY_MS);

        expect(importHandler.addImportsToDocument).not.toHaveBeenCalled();
    });
});

// Regression for #134: the debounce state was keyed by path.basename, so two
// files sharing a name in different module folders - ordinary in a UEFN
// project - shared one timer and one processing flag. Whichever arrived second
// either cancelled the first file's import or was dropped outright.
describe("DiagnosticsHandler debounce keying", () => {
    const WEAPONS_UTILS = "C:\\Project\\Content\\Weapons\\utils.verse";
    const UI_UTILS = "C:\\Project\\Content\\UI\\utils.verse";

    beforeEach(() => {
        jest.useFakeTimers();
        (vscode.languages.getDiagnostics as jest.Mock).mockReturnValue([{ message: "Unknown identifier `button_device`.", range: { start: { line: 7 } } }]);
    });

    afterEach(() => {
        jest.clearAllTimers();
        jest.useRealTimers();
        jest.clearAllMocks();
    });

    it("does not let one file's diagnostics cancel a same-named file's pending timer", async () => {
        const importHandler = makeImportHandler();
        const handler = new DiagnosticsHandler(vscode.window.createOutputChannel("test"), importHandler, () => false);
        handler.setDelay(DELAY_MS);

        const weaponsUtils = makeDocument(WEAPONS_UTILS);
        const uiUtils = makeDocument(UI_UTILS);

        await handler.handle(weaponsUtils);
        await handler.handle(uiUtils);
        await jest.advanceTimersByTimeAsync(DELAY_MS);

        const imported = (importHandler.addImportsToDocument as jest.Mock).mock.calls.map((call) => call[0]);
        expect(imported).toEqual(expect.arrayContaining([weaponsUtils, uiUtils]));
        expect(imported).toHaveLength(2);
    });

    it("does not drop a same-named file while another is mid-processing", async () => {
        const importHandler = makeImportHandler();
        let releaseFirstImport: () => void = () => {};
        (importHandler.addImportsToDocument as jest.Mock).mockImplementationOnce(
            () =>
                new Promise<number>((resolve) => {
                    releaseFirstImport = () => resolve(1);
                }),
        );

        const handler = new DiagnosticsHandler(vscode.window.createOutputChannel("test"), importHandler, () => false);
        handler.setDelay(DELAY_MS);

        const weaponsUtils = makeDocument(WEAPONS_UTILS);
        const uiUtils = makeDocument(UI_UTILS);

        // Let the first file's timer fire and park inside addImportsToDocument,
        // so its pass is still running when the second file arrives.
        await handler.handle(weaponsUtils);
        await jest.advanceTimersByTimeAsync(DELAY_MS);
        await handler.handle(uiUtils);

        releaseFirstImport();
        await jest.advanceTimersByTimeAsync(DELAY_MS);

        const imported = (importHandler.addImportsToDocument as jest.Mock).mock.calls.map((call) => call[0]);
        expect(imported).toEqual([weaponsUtils, uiUtils]);
    });
});

describe("DiagnosticsHandler.importNow", () => {
    beforeEach(() => {
        jest.useFakeTimers();
        (vscode.languages.getDiagnostics as jest.Mock).mockReturnValue([{ message: "Unknown identifier `button_device`.", range: { start: { line: 7 } } }]);
    });

    afterEach(() => {
        jest.clearAllTimers();
        jest.useRealTimers();
        jest.clearAllMocks();
    });

    it("imports at once while automatic imports are suppressed, and shows no message", async () => {
        const importHandler = makeImportHandler();
        const handler = new DiagnosticsHandler(vscode.window.createOutputChannel("test"), importHandler, () => true);

        await expect(handler.importNow(makeDocument())).resolves.toEqual({ written: 1, needsChoice: false });

        expect(vscode.window.setStatusBarMessage).not.toHaveBeenCalled();
    });

    it("reports a diagnostic that only the user can decide", async () => {
        const importHandler = makeImportHandler();
        (importHandler.extractImportSuggestions as jest.Mock).mockResolvedValue([
            { importStatement: "using { /UnrealEngine.com/Temporary/SpatialMath }", source: "error_message", confidence: "high" },
            { importStatement: "using { /Verse.org/SpatialMath }", source: "error_message", confidence: "high" },
        ]);
        const handler = new DiagnosticsHandler(vscode.window.createOutputChannel("test"), importHandler, () => false);

        await expect(handler.importNow(makeDocument())).resolves.toEqual({ written: 0, needsChoice: true });
    });

    it.each([
        ["auto_first", true],
        ["disabled", false],
    ])("imports none of several owners under the strategy %s, and points to the choice: %s", async (strategy, needsChoice) => {
        const importHandler = makeImportHandler();
        (importHandler.extractImportSuggestions as jest.Mock).mockResolvedValue([
            { importStatement: "using { ShopUI }", source: "error_message", confidence: "high", isOneOfSeveralOwners: true },
            { importStatement: "using { GameUI }", source: "error_message", confidence: "high", isOneOfSeveralOwners: true },
        ]);
        (vscode.workspace.getConfiguration as jest.Mock).mockReturnValueOnce({ get: () => strategy });
        const handler = new DiagnosticsHandler(vscode.window.createOutputChannel("test"), importHandler, () => false);

        await expect(handler.importNow(makeDocument())).resolves.toEqual({ written: 0, needsChoice });
        expect(importHandler.addImportsToDocument).not.toHaveBeenCalled();
    });

    it.each([
        [1, { written: 1 }],
        ["rejected", { written: 0, failed: { count: 1, reason: "rejected" } }],
    ])("writes an import into a module one time, and reports %s", async (outcome, result) => {
        const addImportToModule = jest.fn().mockResolvedValue(outcome);
        const importHandler = { ...makeImportHandler(), addImportToModule } as unknown as ImportHandler;
        const moduleImport = { importStatement: "using { Inner }", moduleChain: ["Outer"] };
        (importHandler.extractImportSuggestions as jest.Mock).mockResolvedValue([{ ...moduleImport, source: "error_message", confidence: "high" }]);
        (vscode.languages.getDiagnostics as jest.Mock).mockReturnValueOnce(["A", "B"].map((name) => ({ message: `Unknown identifier \`${name}\`.`, range: { start: { line: 7 } } })));
        const handler = new DiagnosticsHandler(vscode.window.createOutputChannel("test"), importHandler, () => false);
        const document = makeDocument();

        await expect(handler.importNow(document)).resolves.toEqual({ ...result, needsChoice: false });
        expect(addImportToModule.mock.calls).toEqual([[document, moduleImport]]);
        expect(importHandler.addImportsToDocument).not.toHaveBeenCalled();
    });

    it("counts the imports that were written when another one fails", async () => {
        const importHandler = { ...makeImportHandler(), addImportToModule: jest.fn().mockResolvedValueOnce("rejected").mockResolvedValueOnce(1) } as unknown as ImportHandler;
        const suggestions = [{ importStatement: "using { A }" }, { importStatement: "using { B }", moduleChain: ["M"] }, { importStatement: "using { C }", moduleChain: ["M"] }];
        suggestions.forEach((suggestion) => (importHandler.extractImportSuggestions as jest.Mock).mockResolvedValueOnce([{ ...suggestion, source: "error_message", confidence: "high" }]));
        (vscode.languages.getDiagnostics as jest.Mock).mockReturnValueOnce(suggestions.map(() => ({ message: "Unknown identifier `x`.", range: { start: { line: 7 } } })));
        const handler = new DiagnosticsHandler(vscode.window.createOutputChannel("test"), importHandler, () => false);

        await expect(handler.importNow(makeDocument())).resolves.toEqual({ written: 2, failed: { count: 1, reason: "rejected" }, needsChoice: false });
    });

    it("replaces the armed timer of the document", async () => {
        const importHandler = makeImportHandler();
        const handler = new DiagnosticsHandler(vscode.window.createOutputChannel("test"), importHandler, () => false);
        handler.setDelay(DELAY_MS);

        await handler.handle(makeDocument());
        await handler.importNow(makeDocument());
        await jest.advanceTimersByTimeAsync(DELAY_MS);

        expect(importHandler.addImportsToDocument).toHaveBeenCalledTimes(1);
    });

    it("waits for a pass in progress on the same document", async () => {
        const importHandler = makeImportHandler();
        let releaseFirstImport: () => void = () => {};
        (importHandler.addImportsToDocument as jest.Mock).mockImplementationOnce(
            () =>
                new Promise<number>((resolve) => {
                    releaseFirstImport = () => resolve(1);
                }),
        );
        const handler = new DiagnosticsHandler(vscode.window.createOutputChannel("test"), importHandler, () => false);

        const first = handler.importNow(makeDocument());
        const second = handler.importNow(makeDocument());
        await jest.advanceTimersByTimeAsync(DELAY_MS);
        expect(importHandler.addImportsToDocument).toHaveBeenCalledTimes(1);

        releaseFirstImport();
        await Promise.all([first, second]);
        expect(importHandler.addImportsToDocument).toHaveBeenCalledTimes(2);
    });
});

describe("DiagnosticsHandler, a change while the language server is asked", () => {
    const suggestion = { importStatement: "using { /Fortnite.com/Devices }", source: "error_message", confidence: "high" };
    let answer: () => void;
    let importHandler: ImportHandler;
    let isSuppressed: boolean;
    let handler: DiagnosticsHandler;

    beforeEach(() => {
        jest.useFakeTimers();
        (vscode.languages.getDiagnostics as jest.Mock).mockReturnValue([{ message: "Unknown identifier `button_device`.", range: { start: { line: 7 } } }]);
        importHandler = makeImportHandler();
        (importHandler.extractImportSuggestions as jest.Mock).mockImplementationOnce(() => new Promise((resolve) => (answer = () => resolve([suggestion]))));
        isSuppressed = false;
        handler = new DiagnosticsHandler(vscode.window.createOutputChannel("test"), importHandler, () => isSuppressed);
        handler.setDelay(DELAY_MS);
    });

    afterEach(() => {
        jest.clearAllTimers();
        jest.useRealTimers();
        jest.clearAllMocks();
    });

    it("runs again for diagnostics that arrive during a pass", async () => {
        await handler.handle(makeDocument());
        await jest.advanceTimersByTimeAsync(DELAY_MS);
        await handler.handle(makeDocument());
        answer();
        await jest.advanceTimersByTimeAsync(DELAY_MS);

        expect(importHandler.addImportsToDocument).toHaveBeenCalledTimes(2);
    });

    it("reads the diagnostics again when the document changed", async () => {
        const document = { ...makeDocument(), version: 1 };
        const pass = handler.importNow(document as unknown as vscode.TextDocument);
        (vscode.languages.getDiagnostics as jest.Mock).mockReturnValue([]);
        document.version = 2;
        answer();

        await expect(pass).resolves.toEqual({ written: 0, needsChoice: false });
        expect(importHandler.addImportsToDocument).not.toHaveBeenCalled();
    });

    it("writes nothing when automatic imports are suppressed meanwhile", async () => {
        await handler.handle(makeDocument());
        await jest.advanceTimersByTimeAsync(DELAY_MS);
        isSuppressed = true;
        answer();
        await jest.advanceTimersByTimeAsync(0);

        expect(importHandler.addImportsToDocument).not.toHaveBeenCalled();
    });
});

// Regression for #133: addImportsToDocument reports when applyEdit is
// rejected, and the status message was shown regardless. The user was told
// imports had been added to a document that never changed.
describe("DiagnosticsHandler auto-import reporting", () => {
    beforeEach(() => {
        jest.useFakeTimers();
        (vscode.languages.getDiagnostics as jest.Mock).mockReturnValue([{ message: "Unknown identifier `button_device`.", range: { start: { line: 7 } } }]);
    });

    afterEach(() => {
        jest.clearAllTimers();
        jest.useRealTimers();
        jest.clearAllMocks();
    });

    async function runAutoImport(written: number | "refused" | "rejected"): Promise<void> {
        const importHandler = makeImportHandler();
        (importHandler.addImportsToDocument as jest.Mock).mockResolvedValue(written);

        const handler = new DiagnosticsHandler(vscode.window.createOutputChannel("test"), importHandler, () => false);
        handler.setDelay(DELAY_MS);

        await handler.handle(makeDocument());
        await jest.advanceTimersByTimeAsync(DELAY_MS);
    }

    it("warns and shows no success message when the edit is rejected", async () => {
        await runAutoImport("rejected");

        expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1);
        expect((vscode.window.showWarningMessage as jest.Mock).mock.calls[0][0]).toBe("Could not add 1 import to device.verse. The document may have changed or be read-only.");
        expect(vscode.window.setStatusBarMessage).not.toHaveBeenCalled();
    });

    it("does not blame the document when the extension refused the edit (#485)", async () => {
        await runAutoImport("refused");

        expect((vscode.window.showWarningMessage as jest.Mock).mock.calls).toEqual([
            ["Could not add 1 import to device.verse. The edit failed a safety check in Verse Auto Imports. Please report this bug."],
        ]);
        expect(vscode.window.setStatusBarMessage).not.toHaveBeenCalled();
    });

    it("shows an error when the import fails with an internal error (#558)", async () => {
        const importHandler = makeImportHandler();
        (importHandler.addImportsToDocument as jest.Mock).mockRejectedValue(new Error("scan failed"));
        const handler = new DiagnosticsHandler(vscode.window.createOutputChannel("test"), importHandler, () => false);
        handler.setDelay(DELAY_MS);

        await handler.handle(makeDocument());
        await jest.advanceTimersByTimeAsync(DELAY_MS);

        expect((vscode.window.showErrorMessage as jest.Mock).mock.calls).toEqual([["Failed to add imports to device.verse: scan failed"]]);
        expect(vscode.window.setStatusBarMessage).not.toHaveBeenCalled();
    });

    // Regression for #537: the message came again on each compile of a file
    // that already had the import, and counted the statements asked for.
    it("shows nothing when no import was written", async () => {
        await runAutoImport(0);

        expect(vscode.window.setStatusBarMessage).not.toHaveBeenCalled();
        expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
    });

    it.each([
        [1, "Added 1 import to device.verse"],
        [2, "Added 2 imports to device.verse"],
    ])("reports the number of imports written: %i", async (written, message) => {
        await runAutoImport(written);

        expect(vscode.window.setStatusBarMessage).toHaveBeenCalledTimes(1);
        expect((vscode.window.setStatusBarMessage as jest.Mock).mock.calls[0][0]).toBe(message);
        expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
    });
});

// Regression for #142: the handler had no dispose() and was never added to
// context.subscriptions, so a debounce timer armed by the last keystroke before
// a reload still fired and edited a document belonging to a torn-down
// extension. The debounce delay is user-configurable, 3000 ms by default.
describe("DiagnosticsHandler teardown", () => {
    beforeEach(() => {
        jest.useFakeTimers();
        (vscode.languages.getDiagnostics as jest.Mock).mockReturnValue([{ message: "Unknown identifier `button_device`.", range: { start: { line: 7 } } }]);
    });

    afterEach(() => {
        jest.clearAllTimers();
        jest.useRealTimers();
        jest.clearAllMocks();
    });

    it("cancels a pending debounce timer on dispose", async () => {
        const importHandler = makeImportHandler();
        const handler = new DiagnosticsHandler(vscode.window.createOutputChannel("test"), importHandler, () => false);
        handler.setDelay(DELAY_MS);

        await handler.handle(makeDocument());
        expect(jest.getTimerCount()).toBe(1);

        handler.dispose();
        expect(jest.getTimerCount()).toBe(0);

        await jest.advanceTimersByTimeAsync(DELAY_MS);
        expect(importHandler.addImportsToDocument).not.toHaveBeenCalled();
    });

    it("does not apply an edit when teardown lands mid-callback", async () => {
        // clearTimeout cannot reach a callback that has already started, and
        // the callback awaits suggestion extraction before it edits. Park it
        // there, tear down, then let it continue.
        const importHandler = makeImportHandler();
        let releaseSuggestions: () => void = () => {};
        (importHandler.extractImportSuggestions as jest.Mock).mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    releaseSuggestions = () => resolve([{ importStatement: "using { /Fortnite.com/Devices }", confidence: "high" }]);
                }),
        );

        const handler = new DiagnosticsHandler(vscode.window.createOutputChannel("test"), importHandler, () => false);
        handler.setDelay(DELAY_MS);

        await handler.handle(makeDocument());
        await jest.advanceTimersByTimeAsync(DELAY_MS);

        handler.dispose();
        releaseSuggestions();
        await jest.advanceTimersByTimeAsync(0);

        expect(importHandler.addImportsToDocument).not.toHaveBeenCalled();
    });

    it("arms no new timer for diagnostics that arrive after dispose", async () => {
        // The diagnostics listener awaits openTextDocument before calling
        // handle, so a continuation can resume after teardown and put back
        // the very timer dispose just cancelled.
        const importHandler = makeImportHandler();
        const handler = new DiagnosticsHandler(vscode.window.createOutputChannel("test"), importHandler, () => false);
        handler.setDelay(DELAY_MS);

        handler.dispose();
        await handler.handle(makeDocument());

        expect(jest.getTimerCount()).toBe(0);

        await jest.advanceTimersByTimeAsync(DELAY_MS);
        expect(importHandler.extractImportSuggestions).not.toHaveBeenCalled();
    });
});
