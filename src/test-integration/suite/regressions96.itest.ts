import * as assert from "assert";
import * as path from "path";
import * as vscode from "vscode";
import { DiagnosticInjector, WorkspaceSettings, assertNoDocumentChange, contentRoot, corpusMessage, docText, openFixture, sleep, waitForDocumentChange } from "./helpers";

/**
 * Long enough for the fixture debounce (100ms) to elapse and for the extension
 * to have edited the document, if it were going to.
 */
const PAST_DEBOUNCE_MS = 1500;

const IMPORT = "using { /Fortnite.com/Devices }";

function fixtureUri(fileName: string): vscode.Uri {
    return vscode.Uri.file(path.join(contentRoot(), fileName));
}

/**
 * Whether the user has the file open, which is what the openFiles scope means.
 * Deliberately not vscode.workspace.textDocuments: ModuleVisibilityWriter opens
 * every .verse file in the project to find a declaration, so that list holds
 * the whole project and would make this assertion vacuous.
 */
function hasTab(uri: vscode.Uri): boolean {
    return vscode.window.tabGroups.all.some((group) => group.tabs.some((tab) => tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === uri.toString()));
}

/**
 * The document text as the extension would have left it. Opening the file here
 * is after the fact - the debounce window has already elapsed - and returns the
 * same instance the extension edited, if it edited one.
 */
async function textAfterTheFact(uri: vscode.Uri): Promise<string> {
    return docText(await vscode.workspace.openTextDocument(uri));
}

describe("auto-import scope (issue #96)", () => {
    let injector: DiagnosticInjector;
    let settings: WorkspaceSettings;

    beforeEach(() => {
        injector = new DiagnosticInjector("verse-itest-scope");
        settings = new WorkspaceSettings();
    });

    afterEach(async () => {
        injector.dispose();
        await settings.restoreAll();
    });

    it("activeFile leaves an open but unfocused document alone, and still imports the focused one", async () => {
        const background = await openFixture("r96_background.verse");
        // Opened second, so it holds focus and background does not.
        const foreground = await openFixture("r96_foreground.verse");
        await settings.set("general.autoImportScope", "activeFile");
        await sleep(300);

        injector.inject(background, [corpusMessage("unknown-with-suggestion-class-context")], "button_device");
        await assertNoDocumentChange(background, PAST_DEBOUNCE_MS);

        // The positive half: the gate must bound auto-import, not switch it
        // off. Without this a gate that rejected everything would pass.
        injector.inject(foreground, [corpusMessage("unknown-with-suggestion-class-context")], "button_device");
        await waitForDocumentChange(foreground, (text) => text.includes(IMPORT), "auto-import of the focused document under activeFile");
    });

    it("openFiles still imports into an open but unfocused document", async () => {
        const target = await openFixture("r96_open_unfocused.verse");
        // Opened second, so target is open in a tab without holding focus.
        await openFixture("r96_foreground.verse");
        await settings.set("general.autoImportScope", "openFiles");
        await sleep(300);
        assert.notStrictEqual(vscode.window.activeTextEditor?.document.uri.toString(), target.uri.toString(), "target must be unfocused, or this would pass through activeUri instead of the tab list");

        injector.inject(target, [corpusMessage("unknown-with-suggestion-class-context")], "button_device");

        // The only test that exercises a positive tab-list match. If a tab uri
        // ever stopped matching the uri diagnostics arrive on, openFiles would
        // silently degrade to never importing and every other case here would
        // still pass: two of them assert a negative, and the third matches
        // through activeUri.
        await waitForDocumentChange(target, (text) => text.includes(IMPORT), "auto-import of the open but unfocused document under openFiles");
    });

    it("openFiles does not edit a file the user never opened", async () => {
        await settings.set("general.autoImportScope", "openFiles");
        await sleep(300);
        const uri = fixtureUri("r96_never_opened.verse");
        assert.strictEqual(hasTab(uri), false, "fixture must be untabbed for this test to mean anything");

        // Diagnostics arrive on the uri with no document behind it, the way the
        // Verse LSP publishes them project-wide.
        injector.injectUri(uri, [corpusMessage("unknown-with-suggestion-class-context")]);
        await sleep(PAST_DEBOUNCE_MS);

        assert.ok(!(await textAfterTheFact(uri)).includes(IMPORT), "openFiles must not auto-import a file with no tab open");
    });

    it("allFiles does edit a file the user never opened", async () => {
        // The control for the test above: it shows that the extension would
        // edit an unopened file if the scope did not stop it.
        await settings.set("general.autoImportScope", "allFiles");
        await sleep(300);
        const uri = fixtureUri("r96_never_opened_control.verse");
        assert.strictEqual(hasTab(uri), false, "fixture must be untabbed");

        injector.injectUri(uri, [corpusMessage("unknown-with-suggestion-class-context")]);
        await sleep(PAST_DEBOUNCE_MS);

        assert.ok((await textAfterTheFact(uri)).includes(IMPORT), "allFiles must auto-import project-wide");
    });

    it("by default imports into the open file only (#536)", async () => {
        const open = await openFixture("r536_default_open.verse");
        const closed = fixtureUri("r536_default_closed.verse");
        assert.strictEqual(hasTab(closed), false, "fixture must be untabbed");

        // The closed file goes first, so its debounce has elapsed when the
        // open one changes.
        injector.injectUri(closed, [corpusMessage("unknown-with-suggestion-class-context")]);
        injector.inject(open, [corpusMessage("unknown-with-suggestion-class-context")], "button_device");
        await waitForDocumentChange(open, (text) => text.includes(IMPORT), "auto-import of the open document under the default scope");
        await sleep(PAST_DEBOUNCE_MS);

        assert.ok(!(await textAfterTheFact(closed)).includes(IMPORT), "the default scope must not edit a file with no tab open");
        assert.strictEqual(hasTab(closed), false, "the default scope must not open a file");
    });

    // The document is loaded before its tab opens, as the project path scan
    // leaves it, so no new diagnostics follow the open.
    for (const scope of ["openFiles", "activeFile"]) {
        it(`under ${scope}, imports into a reported file when its tab opens (#536)`, async () => {
            await settings.set("general.autoImportScope", scope);
            const fileName = `r536_opened_later_${scope}.verse`;
            const previous = await vscode.workspace.openTextDocument(fixtureUri("r96_never_opened.verse"));
            const document = await vscode.workspace.openTextDocument(fixtureUri(fileName));

            injector.injectUri(document.uri, [corpusMessage("unknown-with-suggestion-class-context")]);
            await sleep(PAST_DEBOUNCE_MS);
            assert.ok(!docText(document).includes(IMPORT), "no import may land before the tab opens");

            // One click in the Explorer replaces the file in the preview tab.
            await vscode.window.showTextDocument(previous, { preview: true });
            await vscode.window.showTextDocument(document, { preview: true });
            await waitForDocumentChange(document, (text) => text.includes(IMPORT), "auto-import when the tab opens");
        });
    }

    it("does not import into a file that closed before the debounce ended (#536)", async () => {
        await settings.set("general.autoImportDebounceDelay", 1000);
        const document = await openFixture("r536_closed_early.verse");

        injector.inject(document, [corpusMessage("unknown-with-suggestion-class-context")], "button_device");
        // Long enough for the diagnostic to arrive while the tab is open.
        await sleep(300);
        assert.ok(hasTab(document.uri), "the file must be open when the diagnostic arrives");
        await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
        assert.strictEqual(hasTab(document.uri), false, "the file must be closed before the debounce ends");
        await sleep(PAST_DEBOUNCE_MS);

        assert.ok(!(await textAfterTheFact(document.uri)).includes(IMPORT), "a closed file must not be edited");
    });

    // Nothing reports again here, so only the event can start the import.
    for (const { name, fileName, holdBack, bringBack } of [
        {
            name: "auto-import comes on",
            fileName: "r608_auto_import.verse",
            holdBack: () => settings.set("general.autoImport", false),
            bringBack: () => settings.set("general.autoImport", true),
        },
        {
            name: "a snooze is cancelled",
            fileName: "r608_snooze.verse",
            holdBack: () => vscode.commands.executeCommand("verseAutoImports.snoozeAutoImport"),
            bringBack: () => vscode.commands.executeCommand("verseAutoImports.cancelSnooze"),
        },
        {
            name: "the scope becomes wider",
            fileName: "r608_scope.verse",
            holdBack: () => settings.set("general.autoImportScope", "activeFile"),
            bringBack: () => settings.set("general.autoImportScope", "openFiles"),
        },
    ]) {
        it(`imports what is already reported when ${name} (#608)`, async () => {
            const document = await openFixture(fileName);
            // Opened second, so that activeFile leaves the document out.
            await openFixture("r96_foreground.verse");
            await holdBack();
            try {
                await sleep(300);
                injector.inject(document, [corpusMessage("unknown-with-suggestion-class-context")], "button_device");
                await assertNoDocumentChange(document, PAST_DEBOUNCE_MS);
            } finally {
                await bringBack();
            }

            await waitForDocumentChange(document, (text) => text.includes(IMPORT), `auto-import when ${name}`);
        });
    }

    it("Add Missing Imports in Project imports into open and unopened files (#536)", async () => {
        // Off, so that only the command can make the edits.
        await settings.set("general.autoImport", false);
        const open = await openFixture("r536_command_open.verse");
        const closed = fixtureUri("r536_command_closed.verse");
        assert.strictEqual(hasTab(closed), false, "fixture must be untabbed");

        injector.inject(open, [corpusMessage("unknown-with-suggestion-class-context")], "button_device");
        injector.injectUri(closed, [corpusMessage("unknown-with-suggestion-class-context")]);
        await sleep(PAST_DEBOUNCE_MS);
        assert.ok(!docText(open).includes(IMPORT), "no import may land before the command runs");

        await vscode.commands.executeCommand("verseAutoImports.addMissingImportsInProject");

        const changed = await vscode.workspace.openTextDocument(closed);
        assert.ok(docText(open).includes(IMPORT), "the command must import into the open file");
        assert.ok(docText(changed).includes(IMPORT), "the command must import into the unopened file");
        assert.ok(open.isDirty && changed.isDirty, "the command must leave the files unsaved for review");
    });
});
