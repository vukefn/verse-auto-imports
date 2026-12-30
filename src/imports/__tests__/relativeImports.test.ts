import * as vscode from "vscode";
import { scanModuleImports } from "../ImportScanner";
import { moduleImportsAround } from "../moduleBody";
import { resolveRelativeImports } from "../relativeImports";

const hover = () => vscode.commands.executeCommand as jest.Mock;
const diagnostics = () => vscode.languages.getDiagnostics as jest.Mock;

/** Answers a hover only on the first character of one of the names. */
function defineModules(text: string, modules: Record<string, string>): void {
    hover().mockImplementation(async (_command: string, _uri: unknown, { line, character }: vscode.Position) => {
        const rest = text.split("\n")[line].slice(character);
        const name = Object.keys(modules).find((key) => new RegExp(`^${key}(?!\\w)`).test(rest));
        return name ? [{ contents: [`(${modules[name]}:)${name}`] }] : [];
    });
}

async function resolve(text: string, imports = scanModuleImports(text.split("\n"))): Promise<string[]> {
    const result = resolveRelativeImports({ uri: vscode.Uri.file("C:/Project/Content/a.verse"), getText: () => text } as unknown as vscode.TextDocument, imports);
    await jest.advanceTimersByTimeAsync(60_000);
    return result;
}

describe("resolveRelativeImports", () => {
    beforeEach(() => {
        jest.useFakeTimers();
        (vscode.extensions.getExtension as jest.Mock).mockReturnValue({});
    });

    afterEach(() => {
        jest.useRealTimers();
        hover().mockReset().mockResolvedValue(undefined);
        diagnostics().mockReset().mockReturnValue([]);
        (vscode.extensions.getExtension as jest.Mock).mockReset();
    });

    it.each([
        ["one line", "using { /Verse.org/Random }\nusing { Systems.Math }\n"],
        ["an indented pair", "using:\n    Systems.Math\n"],
        ["a braced clause on several lines", "using {\n    Systems.Math\n}\n"],
        ["a line with another import", "using { Systems.Math.Sub }; using { Systems.Math }\n"],
    ])("gives the module of an import on %s", async (_case, text) => {
        defineModules(text, { Math: "/P/Systems", Sub: "/P/Systems/Math" });

        expect(await resolve(text)).toContain("/P/Systems/Math");
    });

    it("finds an import in a module body", async () => {
        const text = "Shop := module:\n    using { Systems.Math }\n    A:int = 1\n";
        defineModules(text, { Math: "/P/Systems" });

        expect(await resolve(text, moduleImportsAround(text, 2, 2))).toEqual(["/P/Systems/Math"]);
    });

    it("leaves out an ambiguous import, and one without an answer", async () => {
        const text = "using { Shop }\nusing { Math }\nusing { Gone }\n";
        defineModules(text, { Shop: "/P/A", Math: "/P" });
        diagnostics().mockReturnValue([{ code: 3588, message: "", severity: vscode.DiagnosticSeverity.Error, range: { start: { line: 0, character: 8 } } }]);

        expect(await resolve(text)).toEqual(["/P/Math"]);
    });

    it.each([
        ["without a relative import", "using { /Verse.org/Random }\n", {}],
        ["without Epic's extension", "using { Math }\n", undefined],
    ])("asks nothing %s", async (_case, text, extension) => {
        (vscode.extensions.getExtension as jest.Mock).mockReturnValue(extension);

        expect(await resolve(text)).toEqual([]);
        expect(hover()).not.toHaveBeenCalled();
    });
});
