import * as assert from "assert";
import * as vscode from "vscode";
import { DiagnosticInjector, corpusMessage, docText, normalizeEol, openFixture, sleep, waitForDocumentChange } from "./helpers";
import { pressCtrl } from "./keyboard";

/** The paste API is stable from VS Code 1.97 on. */
const [major, minor] = vscode.version.split(".").map(Number);
const hasPasteApi = major > 1 || minor >= 97;

async function waitForClipboard(text: string): Promise<void> {
    for (let i = 0; i < 50; i++) {
        if (normalizeEol(await vscode.env.clipboard.readText()) === normalizeEol(text)) {
            return;
        }
        await sleep(100);
    }
    assert.fail("The copy did not reach the clipboard");
}

describe("paste from another Verse file", () => {
    let injector: DiagnosticInjector;
    let clipboard: string;

    beforeEach(async () => {
        injector = new DiagnosticInjector("verse-itest-paste");
        clipboard = await vscode.env.clipboard.readText();
    });

    afterEach(async () => {
        injector.dispose();
        await vscode.env.clipboard.writeText(clipboard);
    });

    it("imports the module of the source file for a name that several modules define", async function () {
        if (!hasPasteApi) {
            this.skip();
        }
        const source = await openFixture("r621_paste_source.verse");
        const line = source.lineAt(3);
        // Awaited, because a key press can overtake a selection that is set on the editor.
        await vscode.window.showTextDocument(source, { preview: false, selection: line.rangeIncludingLineBreak });
        await pressCtrl("c");
        await waitForClipboard(source.getText(line.rangeIncludingLineBreak));

        const target = await openFixture("r621_paste_target.verse");
        const end = target.lineAt(target.lineCount - 1).range.end;
        await vscode.window.showTextDocument(target, { preview: false, selection: new vscode.Range(end, end) });
        await pressCtrl("v");
        await waitForDocumentChange(target, (text) => text.includes("var Copied:?thing"), "the paste");
        assert.ok(!docText(target).includes("using {"), "the paste itself must add no import");

        injector.inject(target, [corpusMessage("forget-one-of-two-paths")], "thing");
        await waitForDocumentChange(target, (text) => text.includes("using { /GameB/Combat }"), "auto-import of /GameB/Combat");
        assert.ok(!docText(target).includes("/GameA/Combat"));
    });
});
