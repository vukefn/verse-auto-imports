import * as assert from "assert";
import * as vscode from "vscode";
import { docText, openFixture, sleep } from "./helpers";

/**
 * The import spacing must be part of the save, so that the tab is clean after it.
 * Only a real save in a real editor shows this.
 */
describe("issue #144: saving must not re-dirty the document", () => {
    // The fixture is saved here. runTests.ts runs the suite against a scratch
    // copy of the workspace for exactly this reason, so nothing is restored.
    it("applies the import spacing as part of the save and leaves the tab clean", async () => {
        const document = await openFixture("r144_save_spacing.verse");

        // Dirty the document away from the imports so the save actually runs;
        // a clean document does not go through the save at all.
        const probe = new vscode.WorkspaceEdit();
        probe.insert(document.uri, new vscode.Position(document.lineCount, 0), "\n# save probe\n");
        assert.ok(await vscode.workspace.applyEdit(probe), "probe edit failed");

        assert.ok(await document.save(), "save failed");
        // The pre-fix edit landed just after the save resolved, so the dirty
        // assertion below needs to give it the chance to.
        await sleep(500);

        assert.strictEqual(document.isDirty, false, "the document must not be modified again by its own save");
        assert.ok(docText(document).includes("using { /Fortnite.com/Devices }\n\nr144_save_spacing"), `the blank line after the import block is missing, got:\n${docText(document)}`);
    });
});
