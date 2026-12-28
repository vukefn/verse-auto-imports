import * as assert from "assert";
import * as vscode from "vscode";
import { docText, openFixture } from "./helpers";

const SCOPE = "/vukefn@fortnite.com/VerseAutoImportsIntegrationHarness";
const RELATIVE = "using { HarnessDeclared }";
const ABSOLUTE = `using { ${SCOPE}/HarnessDeclared }`;

describe("path conversion", () => {
    let languageServer: vscode.Disposable;

    // Answers as Epic's language server does: a bare name shows its definition,
    // and an absolute path shows nothing.
    before(() => {
        languageServer = vscode.languages.registerHoverProvider("verse", {
            provideHover: (document, position) =>
                document.lineAt(position.line).text === RELATIVE ? new vscode.Hover(new vscode.MarkdownString().appendCodeblock(`(${SCOPE}:)HarnessDeclared`, "verse")) : undefined,
        });
    });

    after(() => languageServer.dispose());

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
});
