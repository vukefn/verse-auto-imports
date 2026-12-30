import * as vscode from "vscode";
import { CompileTracker } from "../CompileTracker";
import { scanModuleImports } from "../ImportScanner";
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

async function resolve(text: string, { edited = text, tracker = { isCurrent: () => true } as CompileTracker } = {}): Promise<string[] | undefined> {
    let now = text;
    const document = { uri: vscode.Uri.file("C:/Project/Content/a.verse"), getText: () => now } as unknown as vscode.TextDocument;
    const result = resolveRelativeImports(document, scanModuleImports(text.split("\n")), tracker);
    now = edited;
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

    it("keeps the answer when the import is cut right after the call", async () => {
        const text = "using { Math }\n";
        defineModules(text, { Math: "/P" });

        expect(await resolve(text, { edited: "" })).toEqual(["/P/Math"]);
    });

    it("waits for the compile of the last edit", async () => {
        const text = "using { Math }\n";
        defineModules(text, { Math: "/P/Old" });
        const whenCompiled = jest.fn(async () => defineModules(text, { Math: "/P/New" }));

        expect(await resolve(text, { tracker: { isCurrent: () => false, whenCompiled } as unknown as CompileTracker })).toEqual(["/P/New/Math"]);
    });

    it("drops an answer about another module than the import names", async () => {
        const text = "using { B.Math }\n";
        defineModules(text, { Math: "/P/A" });

        expect(await resolve(text)).toBeUndefined();
    });

    it("waits longer while the first compile of the server still runs", async () => {
        const text = "using { Math }\n";
        hover().mockResolvedValue([]);
        setTimeout(() => defineModules(text, { Math: "/P" }), 25_000);

        expect(await resolve(text)).toEqual(["/P/Math"]);
    });

    it("gives no list when one import of several is ambiguous or gets no answer", async () => {
        const text = "using { Shop }\nusing { Math }\n";
        defineModules(text, { Math: "/P" });
        expect(await resolve(text)).toBeUndefined();

        defineModules(text, { Shop: "/P/A", Math: "/P" });
        expect(await resolve(text)).toEqual(["/P/A/Shop", "/P/Math"]);

        diagnostics().mockReturnValue([{ code: 3588, message: "", severity: vscode.DiagnosticSeverity.Error, range: { start: { line: 0, character: 8 } } }]);
        expect(await resolve(text)).toBeUndefined();
    });

    it.each([
        ["without a relative import", "using { /Verse.org/Random }\n", {}, []],
        ["without Epic's extension", "using { Math }\n", undefined, undefined],
    ])("asks nothing %s", async (_case, text, extension, expected) => {
        (vscode.extensions.getExtension as jest.Mock).mockReturnValue(extension);

        expect(await resolve(text)).toEqual(expected);
        expect(hover()).not.toHaveBeenCalled();
    });
});
