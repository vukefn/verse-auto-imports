import * as vscode from "vscode";
import { applyTextEdits } from "../extensionEdits";

const range = (startLine: number, startCharacter: number, endLine: number, endCharacter: number): vscode.Range =>
    new vscode.Range(new vscode.Position(startLine, startCharacter), new vscode.Position(endLine, endCharacter));

describe("applyTextEdits", () => {
    it("reads every position in the text as it was, whatever the order of the edits", () => {
        const edits = [vscode.TextEdit.replace(range(2, 0, 2, 1), "C"), vscode.TextEdit.insert(new vscode.Position(0, 0), "new\n"), vscode.TextEdit.delete(range(1, 0, 2, 0))];
        expect(applyTextEdits("a\nb\nc\n", edits)).toBe("new\na\nC\n");
    });

    it("counts CRLF as one line end", () => {
        expect(applyTextEdits("a\r\nb\r\n", [vscode.TextEdit.insert(new vscode.Position(1, 1), "!")])).toBe("a\r\nb!\r\n");
    });

    it("puts a position below the last line at the end", () => {
        expect(applyTextEdits("a", [vscode.TextEdit.insert(new vscode.Position(5, 0), "!")])).toBe("a!");
    });

    it("refuses edits that overlap", () => {
        expect(() => applyTextEdits("abc", [vscode.TextEdit.delete(range(0, 0, 0, 2)), vscode.TextEdit.delete(range(0, 1, 0, 3))])).toThrow(/Overlapping/);
    });
});
