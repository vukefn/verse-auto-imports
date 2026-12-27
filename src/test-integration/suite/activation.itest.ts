import * as assert from "assert";
import * as path from "path";
import * as vscode from "vscode";
import { EXTENSION_ID, contentRoot, docText, openFixture, sleep } from "./helpers";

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

    // Each open document costs the Verse language server work, so a cold cache
    // must not scan the project until a conversion needs it.
    it("opens no project file of its own when a workspace starts", async () => {
        await sleep(3000);

        assert.deepStrictEqual(openedProjectFiles, ["activation_probe.verse"]);
    });

    it("scans the project at the first conversion, which finds the declared module", async () => {
        const document = await openFixture("r538_convert.verse");
        assert.ok(!openedProjectFiles.includes("r538_scan/declares.verse"), "the project was scanned before the conversion");

        await vscode.commands.executeCommand("verseAutoImports.convertToFullPath", document, document.lineAt(0).text, 0);

        assert.strictEqual(docText(document).trim(), "using { /vukefn@fortnite.com/VerseAutoImportsIntegrationHarness/r538_scan/HarnessDeclared }");
        assert.ok(openedProjectFiles.includes("r538_scan/declares.verse"), "the conversion did not scan the project");
    });

    it("activates even though the project's Assets.digest.verse cannot exist", async () => {
        // The fixture .uefnproject title is VerseAutoImportsIntegrationHarness,
        // so the %LOCALAPPDATA% UnrealEditorFortnite digest path resolves to a
        // directory no UEFN install has. Activation must have degraded
        // gracefully; auto-import still working is asserted by the auto-import
        // suite against the same workspace.
        const extension = vscode.extensions.getExtension(EXTENSION_ID);
        assert.ok(extension, `${EXTENSION_ID} not found in the test host`);
        assert.strictEqual(extension.isActive, true, "extension should be active despite the missing assets digest");
    });
});
