import * as vscode from "vscode";
import { LineTracker } from "../LineTracker";

const uri = vscode.Uri.file("C:/Project/Content/a.verse");

/** [start line, start character, end line, end character, new text] */
type Change = [number, number, number, number, string];

/** A tracker of `uri`, and a function that edits a document. */
function tracked() {
    const tracker = new LineTracker(uri);
    const listener = (vscode.workspace.onDidChangeTextDocument as jest.Mock).mock.lastCall![0] as (event: unknown) => void;
    const edit = (changes: Change[], edited = uri) =>
        listener({
            document: { uri: edited },
            contentChanges: changes.map(([line, character, endLine, endCharacter, text]) => ({
                range: new vscode.Range(new vscode.Position(line, character), new vscode.Position(endLine, endCharacter)),
                text,
            })),
        });
    return { tracker, edit };
}

describe("LineTracker", () => {
    it.each<[string, Change, number | undefined]>([
        ["lines typed above", [1, 0, 1, 0, "a\r\nb\r\n"], 7],
        ["a line typed directly above", [5, 0, 5, 0, "a\n"], 6],
        ["a line break at the end of the line above", [4, 3, 4, 3, "\n"], 6],
        ["lines deleted above", [1, 0, 3, 0, ""], 3],
        ["a line typed below", [5, 10, 5, 10, "\na"], 5],
        ["an edit inside the line", [5, 0, 5, 10, "other"], 5],
        ["an edit below", [6, 0, 9, 0, ""], 5],
        ["a block that is replaced around it", [4, 0, 7, 0, "a\nb\nc\n"], undefined],
        ["a block that is replaced from it on", [5, 0, 7, 0, "a\nb\n"], undefined],
    ])("follows line 5 through %s", (_name, change, expected) => {
        const { tracker, edit } = tracked();
        edit([change]);
        expect(tracker.lineNow(5)).toBe(expected);
    });

    it("adds up the changes of several events, and of one", () => {
        const { tracker, edit } = tracked();
        edit([
            [3, 0, 3, 0, "a\n"],
            [1, 0, 1, 0, "a\n"],
        ]);
        edit([[0, 0, 1, 0, ""]]);
        expect(tracker.lineNow(5)).toBe(6);
    });

    it("leaves out another document, and what came before a restart", () => {
        const { tracker, edit } = tracked();
        edit([[0, 0, 0, 0, "a\n"]], vscode.Uri.file("C:/Project/Content/b.verse"));
        expect(tracker.lineNow(5)).toBe(5);

        edit([[0, 0, 0, 0, "a\n"]]);
        tracker.restart();
        expect(tracker.lineNow(5)).toBe(5);
    });
});
