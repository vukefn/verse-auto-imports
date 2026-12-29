import * as vscode from "vscode";
import { CompileTracker } from "../CompileTracker";

const source = vscode.Uri.file("C:/Project/Content/a.verse");
const marker = vscode.Uri.file("C:/Digests/Verse/Verse.digest.verse");

describe("CompileTracker", () => {
    let tracker: CompileTracker;
    let edit: (uri: vscode.Uri, contentChanges?: unknown[]) => void;
    let publish: (uri: vscode.Uri, warnings?: number) => void;

    beforeEach(() => {
        jest.useFakeTimers();
        tracker = new CompileTracker();
        const lastListener = (event: unknown) => (event as jest.Mock).mock.lastCall![0] as (event: unknown) => void;
        const onEdit = lastListener(vscode.workspace.onDidChangeTextDocument);
        const onDiagnostics = lastListener(vscode.languages.onDidChangeDiagnostics);
        edit = (uri, contentChanges = [{}]) => onEdit({ document: { uri }, contentChanges });
        publish = (uri, warnings = 1) => {
            jest.mocked(vscode.languages.getDiagnostics).mockReturnValue(new Array(warnings).fill({}));
            onDiagnostics({ uris: [uri] });
        };
    });

    afterEach(() => {
        tracker.dispose();
        jest.useRealTimers();
    });

    const waitsFor = async (ms: number) => {
        let isOver = false;
        void tracker.whenCompiled(5_000).then(() => (isOver = true));
        await jest.advanceTimersByTimeAsync(ms);
        return !isOver;
    };

    it("waits for the compile after an edit", async () => {
        edit(source);
        expect(await waitsFor(1_000)).toBe(true);
        publish(marker);
        expect(await waitsFor(0)).toBe(false);
    });

    it("does not take the diagnostics of another file for the end of a compile", async () => {
        edit(source);
        publish(source);
        expect(await waitsFor(1_000)).toBe(true);
    });

    it("does not take a syntax error, which empties the marker, for the end of a compile", async () => {
        edit(source);
        publish(marker, 0);
        expect(await waitsFor(1_000)).toBe(true);
        expect(tracker.isCurrent()).toBe(false);
    });

    it.each<[string, () => void]>([
        ["there was no edit", () => undefined],
        ["the edit was in a file of another language", () => edit(vscode.Uri.file("C:/Project/notes.md"))],
        ["the event of the document has no change of its text", () => edit(source, [])],
    ])("does not wait when %s", async (_name, act) => {
        act();
        expect(await waitsFor(0)).toBe(false);
    });

    it("stops waiting at the limit", async () => {
        edit(source);
        expect(await waitsFor(4_900)).toBe(true);
        expect(await waitsFor(5_100)).toBe(false);
    });
});
