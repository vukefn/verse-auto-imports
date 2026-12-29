import * as vscode from "vscode";
import { CompileTracker } from "../CompileTracker";

const uri = vscode.Uri.file("C:/Project/Content/a.verse");

describe("CompileTracker", () => {
    let tracker: CompileTracker;
    let edit: () => void;
    let publish: () => void;

    beforeEach(() => {
        jest.useFakeTimers();
        tracker = new CompileTracker();
        const lastListener = (event: unknown) => (event as jest.Mock).mock.lastCall![0] as (event: unknown) => void;
        const onEdit = lastListener(vscode.workspace.onDidChangeTextDocument);
        const onDiagnostics = lastListener(vscode.languages.onDidChangeDiagnostics);
        edit = () => onEdit({ document: { uri }, contentChanges: [{}] });
        publish = () => onDiagnostics({ uris: [uri] });
    });

    afterEach(() => jest.useRealTimers());

    const after = (ms: number, action: () => void) => {
        jest.advanceTimersByTime(ms);
        action();
    };

    it("needs one result after a single edit", () => {
        expect(tracker.isCurrent(uri)).toBe(true);
        edit();
        expect(tracker.isCurrent(uri)).toBe(false);
        after(900, publish);
        expect(tracker.isCurrent(uri)).toBe(true);
    });

    it("does not take the result of a compile that an earlier edit started", () => {
        edit();
        after(1_300, edit);
        after(700, publish);
        expect(tracker.isCurrent(uri)).toBe(false);
        after(2_000, publish);
        expect(tracker.isCurrent(uri)).toBe(true);
    });

    it("takes one result for a series of edits when no other follows it", () => {
        edit();
        after(300, edit);
        after(600, publish);
        after(2_800, () => expect(tracker.isCurrent(uri)).toBe(false));
        after(200, () => expect(tracker.isCurrent(uri)).toBe(true));
    });

    it("ignores diagnostics that come too soon to be of a compile", () => {
        edit();
        after(100, publish);
        expect(tracker.isCurrent(uri)).toBe(false);
    });

    it("stops waiting at the limit", async () => {
        edit();
        const isCurrent = tracker.whenCurrent(uri, 5_000);
        await jest.advanceTimersByTimeAsync(5_100);
        expect(await isCurrent).toBe(false);
    });
});
