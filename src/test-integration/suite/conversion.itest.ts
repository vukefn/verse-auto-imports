import * as assert from "assert";
import * as vscode from "vscode";
import { docText, openFixture, WorkspaceSettings } from "./helpers";

const SCOPE = "/vukefn@fortnite.com/VerseAutoImportsIntegrationHarness";
const RELATIVE = "using { HarnessDeclared }";
const ABSOLUTE = `using { ${SCOPE}/HarnessDeclared }`;

describe("path conversion", () => {
    let languageServer: vscode.Disposable;
    let compiles: NodeJS.Timeout;
    const location = new vscode.Location(vscode.Uri.file("answers.verse"), new vscode.Position(0, 0));

    // Answers as Epic's language server does: a bare name shows its definition,
    // an absolute path shows nothing, and a symbol carries its scope.
    before(() => {
        const digest = vscode.languages.createDiagnosticCollection("verse-itest-digest");
        // The same warnings each time, as after each compile of the server.
        const warning = new vscode.Diagnostic(new vscode.Range(0, 0, 0, 1), "Deprecated", vscode.DiagnosticSeverity.Warning);
        compiles = setInterval(() => digest.set(vscode.Uri.file("Verse.digest.verse"), [warning]), 500);
        languageServer = vscode.Disposable.from(
            digest,
            vscode.languages.registerHoverProvider("verse", {
                provideHover: (document, position) =>
                    document.lineAt(position.line).text === RELATIVE ? new vscode.Hover(new vscode.MarkdownString().appendCodeblock(`(${SCOPE}:)HarnessDeclared`, "verse")) : undefined,
            }),
            vscode.languages.registerWorkspaceSymbolProvider({
                provideWorkspaceSymbols: () =>
                    [`(${SCOPE}:)HarnessDeclared`, "(/Verse.org/SpatialMath:)vector3"].map((name) => new vscode.SymbolInformation(name, vscode.SymbolKind.Module, "", location)),
            }),
        );
    });

    after(() => {
        clearInterval(compiles);
        languageServer.dispose();
    });

    it("writes the compiler's path, goes back to the name, and opens no other file", async () => {
        const opened: string[] = [];
        const document = await openFixture("conversion.verse");
        const listener = vscode.workspace.onDidOpenTextDocument(({ uri }) => {
            if (uri.scheme === "file") opened.push(uri.fsPath);
        });

        try {
            await vscode.commands.executeCommand("verseAutoImports.convertToAbsolutePath", document.uri.toString(), RELATIVE, 0);
            assert.strictEqual(docText(document).trim(), ABSOLUTE);

            await vscode.commands.executeCommand("verseAutoImports.convertToRelativePath", document.uri.toString(), ABSOLUTE, 0);
            assert.strictEqual(docText(document).trim(), RELATIVE);
        } finally {
            listener.dispose();
        }
        assert.deepStrictEqual(opened, []);
    });

    it("takes the warnings of the Verse digest as the sign that the server compiled an edit", async () => {
        const document = await openFixture("conversion.verse");
        const edit = new vscode.WorkspaceEdit();
        edit.replace(document.uri, new vscode.Range(0, 0, document.lineCount, 0), `${RELATIVE}\n# edited\n`);
        await vscode.workspace.applyEdit(edit);

        // Without the sign, the command waits ten seconds.
        const start = Date.now();
        await vscode.commands.executeCommand("verseAutoImports.convertToAbsolutePath", document.uri.toString(), RELATIVE, 0);
        assert.strictEqual(document.lineAt(0).text, ABSOLUTE);
        assert.ok(Date.now() - start < 8_000);
    });

    /** Puts `text` in the fixture, with the cursor on `line`. */
    async function showText(text: string, line: number): Promise<vscode.TextDocument> {
        const document = await openFixture("conversion.verse");
        const edit = new vscode.WorkspaceEdit();
        edit.replace(document.uri, new vscode.Range(0, 0, document.lineCount, 0), text);
        await vscode.workspace.applyEdit(edit);
        vscode.window.activeTextEditor!.selection = new vscode.Selection(line, 0, line, 0);
        return document;
    }

    /** The resolved hints of the document. */
    async function hintsOf(document: vscode.TextDocument): Promise<vscode.InlayHint[]> {
        const all = new vscode.Range(0, 0, document.lineCount, 0);
        return vscode.commands.executeCommand<vscode.InlayHint[]>("vscode.executeInlayHintProvider", document.uri, all);
    }

    const labelPart = (hint: vscode.InlayHint) => (hint.label as vscode.InlayHintLabelPart[])[0];
    const linesAndTexts = (hints: vscode.InlayHint[]) => hints.map((hint) => `${hint.position.line}:${hint.position.character} ${labelPart(hint).value}`);

    const IMPORTS = [RELATIVE, "using { HarnessDeclared.Inner }", ABSOLUTE, "using { /Verse.org/Simulation }"];
    const HINTS = [`0:${IMPORTS[0].length} Use absolute path`, `1:${IMPORTS[1].length} Use absolute path`, `2:${IMPORTS[2].length} Use relative path`];

    // Also the check that a value under the former name counts.
    for (const [setting, value] of [
        ["pathConversion.inlayHintVisibility", "always"],
        ["pathConversion.codeLensVisibility", "always"],
    ]) {
        it(`hints each import of the project and no built-in module, with ${setting}`, async () => {
            const settings = new WorkspaceSettings();
            try {
                await settings.set(setting, value);
                const document = await showText(`${IMPORTS.join("\n")}\n`, 0);

                assert.deepStrictEqual(linesAndTexts(await hintsOf(document)), HINTS);
                assert.deepStrictEqual(await vscode.commands.executeCommand("vscode.executeCodeLensProvider", document.uri), []);
            } finally {
                await settings.restoreAll();
            }
        });
    }

    it("shows the hints again after the present setting went off and back to its default, with the former one off", async () => {
        const settings = new WorkspaceSettings();
        const former = () => vscode.workspace.getConfiguration("verseAutoImports").inspect("pathConversion.enableCodeLens")?.workspaceValue;
        try {
            await settings.set("pathConversion.enableCodeLens", false);
            const document = await showText(`${RELATIVE}\n`, 0);
            assert.deepStrictEqual(await hintsOf(document), []);

            // The Settings editor removes a value that equals the default.
            await settings.set("pathConversion.enableInlayHints", false);
            for (const end = Date.now() + 5_000; former() !== undefined && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 50));
            await settings.set("pathConversion.enableInlayHints", undefined);

            assert.strictEqual(former(), undefined);
            assert.deepStrictEqual(linesAndTexts(await hintsOf(document)), [HINTS[0]]);
        } finally {
            await settings.restoreAll();
        }
    });

    it("hints the import on the line of the cursor", async () => {
        for (const [line, expected] of [...HINTS.map((hint) => [hint]), []].entries()) {
            const document = await showText(`${IMPORTS.join("\n")}\n`, line);
            assert.deepStrictEqual(linesAndTexts(await hintsOf(document)), expected);
        }
    });

    it("converts from the hint and from the link in its hover text", async () => {
        const document = await showText(`${RELATIVE}\n`, 0);
        // VS Code's command does not resolve the hint, so the new path is not in the text yet.
        const [hint] = await hintsOf(document);
        const hover = (hint.tooltip as vscode.MarkdownString).value;
        // Read as VS Code opens a command link: Uri.parse decodes the query once, and the opener does it again.
        const link = vscode.Uri.parse(/\((command:[^)]+)\)/.exec(hover)![1]);
        await vscode.commands.executeCommand(link.path, ...(JSON.parse(decodeURIComponent(link.query)) as unknown[]));
        assert.strictEqual(document.lineAt(0).text, ABSOLUTE);

        const { command, arguments: hintArgs } = labelPart((await hintsOf(document))[0]).command!;
        await vscode.commands.executeCommand(command, ...(hintArgs as unknown[]));
        assert.strictEqual(document.lineAt(0).text, RELATIVE);
    });

    it("converts from the light bulb while inlay hints are off in the editor", async () => {
        const editorSettings = vscode.workspace.getConfiguration("editor");
        try {
            await editorSettings.update("inlayHints.enabled", "off", vscode.ConfigurationTarget.Workspace);
            const document = await showText(`${RELATIVE}\n`, 0);
            const range = new vscode.Range(0, 0, 0, 0);
            const actions = await vscode.commands.executeCommand<vscode.CodeAction[]>("vscode.executeCodeActionProvider", document.uri, range, vscode.CodeActionKind.Refactor.value);
            const action = actions.find(({ title }) => title === "Use absolute path");
            assert.ok(action?.command, "no action for the import");

            await vscode.commands.executeCommand(action.command.command, ...(action.command.arguments as unknown[]));
            assert.strictEqual(document.lineAt(0).text, ABSOLUTE);
        } finally {
            await editorSettings.update("inlayHints.enabled", undefined, vscode.ConfigurationTarget.Workspace);
        }
    });

    it("converts every import of the active file", async () => {
        const document = await showText(`${ABSOLUTE}\n`, 0);
        await vscode.commands.executeCommand("verseAutoImports.convertAllToRelativePath");
        assert.strictEqual(document.lineAt(0).text, RELATIVE);
    });
});
