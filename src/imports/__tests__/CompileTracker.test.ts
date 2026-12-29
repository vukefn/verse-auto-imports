import * as vscode from "vscode";
import { FileSystemWatcher } from "../../__mocks__/vscode";
import { CompileTracker } from "../CompileTracker";

const source = vscode.Uri.file("C:/Project/Content/a.verse");
const marker = vscode.Uri.file("C:/Digests/Verse/Verse.digest.verse");

describe("CompileTracker", () => {
    let tracker: CompileTracker;
    let edit: () => void;
    let open: () => void;
    let verseFiles: FileSystemWatcher;
    let projectFiles: FileSystemWatcher;
    let publish: (uri: vscode.Uri, count: number) => void;
    const compile = () => publish(marker, 138);

    beforeEach(() => {
        jest.useFakeTimers();
        tracker = new CompileTracker();
        [verseFiles, projectFiles] = (vscode.workspace.createFileSystemWatcher as jest.Mock).mock.results.slice(-2).map(({ value }) => value as FileSystemWatcher);
        const lastListener = (event: unknown) => (event as jest.Mock).mock.lastCall![0] as (event: unknown) => void;
        const onEdit = lastListener(vscode.workspace.onDidChangeTextDocument);
        const onOpen = lastListener(vscode.workspace.onDidOpenTextDocument);
        const onDiagnostics = lastListener(vscode.languages.onDidChangeDiagnostics);
        edit = () => onEdit({ document: { uri: source }, contentChanges: [{}] });
        open = () => onOpen({ uri: source });
        publish = (uri, count) => {
            (vscode.languages.getDiagnostics as jest.Mock).mockReturnValue(Array(count).fill({}));
            onDiagnostics({ uris: [uri] });
        };
    });

    afterEach(() => {
        jest.useRealTimers();
        (vscode.languages.getDiagnostics as jest.Mock).mockReset().mockReturnValue([]);
    });

    const after = (ms: number, action: () => void) => {
        jest.advanceTimersByTime(ms);
        action();
    };

    it("needs one compile after a single edit", () => {
        compile();
        after(1_000, edit);
        expect(tracker.isCurrent()).toBe(false);
        after(900, compile);
        expect(tracker.isCurrent()).toBe(true);
    });

    it.each<[string, () => void]>([
        ["an earlier edit", () => edit()],
        ["the opening of a file", () => open()],
    ])("does not take the compile that %s started", (_name, start) => {
        compile();
        after(1_000, start);
        after(1_300, edit);
        after(700, compile);
        expect(tracker.isCurrent()).toBe(false);
        after(2_000, compile);
        expect(tracker.isCurrent()).toBe(true);
    });

    it("does not take the compile of the start for one of the edit", () => {
        edit();
        after(1_000, compile);
        expect(tracker.isCurrent()).toBe(false);
    });

    it("waits for the second compile after an edit during the one of the start, however long both take", () => {
        after(14_000, edit);
        after(1_000, compile);
        after(14_000, () => expect(tracker.isCurrent()).toBe(false));
        compile();
        expect(tracker.isCurrent()).toBe(true);
    });

    it("does not take the compile of a second opened file for the one of an edit", () => {
        compile();
        after(1_000, open);
        after(400, open);
        after(800, compile);
        after(300, edit);
        after(900, compile);
        expect(tracker.isCurrent()).toBe(false);
        after(900, compile);
        expect(tracker.isCurrent()).toBe(true);
    });

    it("does not take a compile of more than 10 seconds for the one of an edit in it", () => {
        after(15_000, compile);
        after(1_000, open);
        after(12_000, edit);
        after(3_000, compile);
        expect(tracker.isCurrent()).toBe(false);
        after(15_000, compile);
        expect(tracker.isCurrent()).toBe(true);
    });

    it("waits for the compile of an edit while another one is only expected", () => {
        after(900, compile);
        edit();
        after(100, edit);
        after(800, compile);
        after(2_500, edit);
        after(700, () => expect(tracker.isCurrent()).toBe(false));
        after(200, compile);
        after(5_500, () => expect(tracker.isCurrent()).toBe(true));
    });

    it("knows that the server compiled already when it starts later", () => {
        (vscode.languages.getDiagnostics as jest.Mock).mockReturnValue([[marker, [{}]]]);
        const late = new CompileTracker();
        const [[onEdit], [onDiagnostics]] = [vscode.workspace.onDidChangeTextDocument, vscode.languages.onDidChangeDiagnostics].map((event) => (event as unknown as jest.Mock).mock.lastCall!);
        jest.advanceTimersByTime(600_000);
        onEdit({ document: { uri: source }, contentChanges: [{}] });
        expect(late.isCurrent()).toBe(false);
        jest.advanceTimersByTime(900);
        onDiagnostics({ uris: [marker] });
        expect(late.isCurrent()).toBe(true);
    });

    describe("after a compile of 900 ms", () => {
        beforeEach(() => {
            compile();
            after(1_000, edit);
            after(900, compile);
        });

        it("waits as long as a longer compile took for the one after it", () => {
            after(1_000, edit);
            after(5_000, edit);
            after(10_000, compile);
            after(16_000, () => expect(tracker.isCurrent()).toBe(false));
            compile();
            expect(tracker.isCurrent()).toBe(true);
        });

        it("waits longer when the project loads again after the running compile", () => {
            after(1_000, edit);
            after(500, () => projectFiles.fireChange("C:/Project/Project.vproject"));
            after(400, compile);
            after(15_000, () => expect(tracker.isCurrent()).toBe(false));
            compile();
            expect(tracker.isCurrent()).toBe(true);
        });

        it("does not wait for the time that a syntax error stood", () => {
            after(1_000, edit);
            publish(marker, 0);
            for (let i = 0; i < 60; i++) after(1_000, edit);
            after(900, compile);
            after(3_000, () => expect(tracker.isCurrent()).toBe(true));
        });
    });

    it("counts a compile that can have started at a syntax error from there", () => {
        edit();
        publish(marker, 0);
        after(5_000, edit);
        after(1_000, compile);
        after(7_000, () => expect(tracker.isCurrent()).toBe(false));
        after(1_100, () => expect(tracker.isCurrent()).toBe(true));
    });

    it("does not wait for minutes after a syntax error that the project opened with", () => {
        publish(marker, 0);
        after(300_000, edit);
        after(900, compile);
        after(2_000, () => expect(tracker.isCurrent()).toBe(false));
        after(1_000, () => expect(tracker.isCurrent()).toBe(true));
    });

    it.each<[string, () => void]>([
        ["a file is made", () => verseFiles.fireCreate(source.fsPath)],
        ["a file is deleted", () => verseFiles.fireDelete(source.fsPath)],
        ["the project file changes", () => projectFiles.fireChange("C:/Project/Project.vproject")],
    ])("waits for a compile after %s", (_name, change) => {
        compile();
        after(1_000, change);
        expect(tracker.isCurrent()).toBe(false);
        after(900, compile);
        expect(tracker.isCurrent()).toBe(true);
    });

    it("does not wait after a save, and does not take its compile for the one of an edit in it", () => {
        compile();
        after(1_000, () => verseFiles.fireChange(source.fsPath));
        expect(tracker.isCurrent()).toBe(true);
        after(300, edit);
        after(600, compile);
        expect(tracker.isCurrent()).toBe(false);
    });

    it("does not take the time that a syntax error stood for the time of a compile", () => {
        after(900, compile);
        after(1_000, edit);
        after(300, () => publish(marker, 0));
        after(60_000, edit);
        after(900, compile);
        after(3_000, () => expect(tracker.isCurrent()).toBe(true));
    });

    it("takes one compile for a series of edits when no other follows it", () => {
        after(900, compile);
        edit();
        after(300, edit);
        after(600, compile);
        after(2_800, () => expect(tracker.isCurrent()).toBe(false));
        after(200, () => expect(tracker.isCurrent()).toBe(true));
    });

    it("ignores a syntax error, which empties the marker, and the diagnostics of other files", () => {
        compile();
        edit();
        after(500, () => publish(marker, 0));
        publish(source, 1);
        expect(tracker.isCurrent()).toBe(false);
    });

    it("stops waiting at the limit", async () => {
        edit();
        const isCurrent = tracker.whenCurrent(5_000);
        await jest.advanceTimersByTimeAsync(5_100);
        expect(await isCurrent).toBe(false);
    });
});
