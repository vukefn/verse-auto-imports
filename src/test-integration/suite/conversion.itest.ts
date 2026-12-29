import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { contentRoot, docText, openFixture, sleep, waitForDocumentChange } from "./helpers";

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
            await vscode.commands.executeCommand("verseAutoImports.convertToFullPath", document, RELATIVE, 0);
            assert.strictEqual(docText(document).trim(), ABSOLUTE);

            await vscode.commands.executeCommand("verseAutoImports.convertToRelativePath", document, ABSOLUTE, 0);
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

        // Without the sign, the command would wait for the user to confirm the path.
        await vscode.commands.executeCommand("verseAutoImports.convertToFullPath", document, RELATIVE, 0);
        assert.strictEqual(document.lineAt(0).text, ABSOLUTE);
    });

    it("writes no relative path after a folder came that the server does not read, until the project file changes", async () => {
        const document = await openFixture("conversion.verse");
        const toRelative = () => vscode.commands.executeCommand("verseAutoImports.convertToRelativePath", document, ABSOLUTE, 0);
        const replaceAll = new vscode.WorkspaceEdit();
        replaceAll.replace(document.uri, new vscode.Range(0, 0, document.lineCount, 0), `${ABSOLUTE}\n`);
        await vscode.workspace.applyEdit(replaceAll);
        const folder = path.join(contentRoot(), "MadeOutside");
        const projectFile = path.join(contentRoot(), "Harness.vproject");

        try {
            fs.mkdirSync(folder);
            fs.writeFileSync(path.join(folder, "made.verse"), "");
            void toRelative();
            await sleep(3000);
            assert.strictEqual(document.lineAt(0).text, ABSOLUTE);

            fs.writeFileSync(projectFile, "{}");
            await sleep(1500);
            void toRelative();
            await waitForDocumentChange(document, (text) => text.startsWith(RELATIVE), "the relative path", 20_000);
        } finally {
            fs.rmSync(folder, { recursive: true, force: true });
            fs.rmSync(projectFile, { force: true });
        }
    });
});
