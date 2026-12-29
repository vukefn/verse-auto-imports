import * as vscode from "vscode";
import { CompileTracker } from "../CompileTracker";

const source = vscode.Uri.file("C:/Project/Content/a.verse");
const marker = vscode.Uri.file("C:/Digests/Verse/Verse.digest.verse");

describe("CompileTracker", () => {
    let tracker: CompileTracker;
    let edit: () => void;
    let open: () => void;
    let publish: (uri: vscode.Uri, count: number) => void;
    const compile = () => publish(marker, 138);

    beforeEach(() => {
        jest.useFakeTimers();
        tracker = new CompileTracker();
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

    it("takes one compile for a series of edits when no other follows it", () => {
        compile();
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
