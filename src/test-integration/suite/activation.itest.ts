import * as assert from "assert";
import * as path from "path";
import * as vscode from "vscode";
import { EXTENSION_ID, contentRoot, sleep } from "./helpers";

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) {
            return;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

describe("extension activation", () => {
    /** Content-relative paths of the project files opened as documents, in order. */
    const openedProjectFiles: string[] = [];
    let openListener: vscode.Disposable;

    before(() => {
        openListener = vscode.workspace.onDidOpenTextDocument((document) => {
            const relative = path.relative(contentRoot(), document.uri.fsPath);
            if (document.uri.scheme === "file" && !relative.startsWith("..") && !path.isAbsolute(relative)) {
                openedProjectFiles.push(relative.replace(/\\/g, "/"));
            }
        });
    });

    after(() => {
        openListener.dispose();
    });

    it("activates via onLanguage:verse when a .verse file opens", async () => {
        const extension = vscode.extensions.getExtension(EXTENSION_ID);
        assert.ok(extension, `${EXTENSION_ID} not found in the test host`);

        const probePath = path.join(contentRoot(), "activation_probe.verse");
        const document = await vscode.workspace.openTextDocument(probePath);

        // Nothing else in the test host registers the language id, so this
        // asserts the manifest's own `languages` contribution; without it the
        // activation event below can never fire.
        assert.strictEqual(document.languageId, "verse", "expected .verse files to get the verse language id");

        await waitFor(() => extension.isActive, 15000, "extension activation");
    });

    // Each open document costs the Verse language server work, so the
    // extension must not open a file that the user did not open.
    it("opens no project file of its own when a workspace starts", async () => {
        await sleep(3000);

        assert.deepStrictEqual(openedProjectFiles, ["activation_probe.verse"]);
    });

    it("activates with a value for the removed useDigestFiles setting", () => {
        const setting = vscode.workspace.getConfiguration("verseAutoImports").inspect("experimental.useDigestFiles");
        assert.strictEqual(setting?.workspaceValue, true, "the fixture workspace should still set the removed setting");
        assert.strictEqual(setting?.defaultValue, undefined, "the extension should no longer register the setting");
        assert.strictEqual(vscode.extensions.getExtension(EXTENSION_ID)?.isActive, true);
    });
});
