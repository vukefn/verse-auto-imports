import * as assert from "assert";
import * as vscode from "vscode";
import { DiagnosticInjector, assertNoDocumentChange, corpusMessage, docText, openFixture, waitForDocumentChange } from "./helpers";

/** Answers symbol requests in the form of Epic's server, with one definition of `image2` in each module. */
function registerOwners(...modules: string[]): vscode.Disposable {
    return vscode.languages.registerWorkspaceSymbolProvider({
        provideWorkspaceSymbols: (query) =>
            query === "image2"
                ? modules.map((module) => {
                      const location = new vscode.Location(vscode.Uri.file(`${module}.verse`), new vscode.Position(0, 0));
                      return new vscode.SymbolInformation(`(${module}:)image2`, vscode.SymbolKind.Variable, "", location);
                  })
                : [],
    });
}

describe("owner of a suggested name", () => {
    let injector: DiagnosticInjector;
    let provider: vscode.Disposable | undefined;

    beforeEach(() => {
        injector = new DiagnosticInjector("verse-itest-owner");
    });

    afterEach(() => {
        injector.dispose();
        provider?.dispose();
    });

    it("imports the module that the language server names, not the compiler's text", async () => {
        provider = registerOwners("/vukefn@fortnite.com/VerseAutoImports/Scripts/Folder1");
        const document = await openFixture("r541_one_owner.verse");
        injector.inject(document, [corpusMessage("did-you-mean-single-asset")], "image2");

        await waitForDocumentChange(document, (text) => text.includes("using { Scripts.Folder1 }"), "auto-import of Scripts.Folder1");
        assert.ok(!docText(document).includes("using { Folder1 }"));
    });

    it("writes nothing for two owners and offers each as a quick fix", async () => {
        provider = registerOwners("/vukefn@fortnite.com/VerseAutoImports/Scripts/Folder1", "/vukefn@fortnite.com/VerseAutoImports/Folder1");
        const document = await openFixture("r541_two_owners.verse");
        injector.inject(document, [corpusMessage("did-you-mean-single-asset")], "image2");

        await assertNoDocumentChange(document);
        const range = vscode.languages.getDiagnostics(document.uri)[0].range;
        const actions = await vscode.commands.executeCommand<vscode.CodeAction[]>("vscode.executeCodeActionProvider", document.uri, range);
        const imports = actions.filter((action) => action.title.includes("Folder1"));
        for (const module of ["{ Scripts.Folder1 }", "{ Folder1 }"]) {
            assert.ok(
                imports.some((action) => action.title.includes(module)),
                `no quick fix for ${module} in: ${actions.map((action) => action.title).join(" | ")}`,
            );
        }
        assert.ok(imports.every((action) => !action.isPreferred));
    });
});
