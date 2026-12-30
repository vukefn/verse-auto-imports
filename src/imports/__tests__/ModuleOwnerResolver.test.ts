import * as path from "path";
import * as vscode from "vscode";
import { ImportFormatter } from "../ImportFormatter";
import { ImportSuggestionExtractor } from "../ImportSuggestionExtractor";
import { LOOKUP_LIMIT_MS, SymbolLookup } from "../SymbolLookup";

const PROJECT = "/mygame@fortnite.com/mygame";
const CONTENT = path.resolve("Content");

const executeCommand = vscode.commands.executeCommand as unknown as jest.Mock;
const findFiles = vscode.workspace.findFiles as unknown as jest.Mock;

const documentAt = (file: string, text = ""): vscode.TextDocument => ({ uri: vscode.Uri.file(path.join(CONTENT, file)), getText: () => text }) as unknown as vscode.TextDocument;

/** Answers a symbol search with the owners of each name, relative to the project's Verse path. */
const defineOwners = (owners: Record<string, string[]>): void => {
    executeCommand.mockImplementation(async (_command: string, name: string) => (owners[name] ?? []).map((owner) => ({ name: `(${PROJECT}${owner}:)${name}` })));
};

/** Gives the workspace these Verse files, relative to its Content folder. */
const defineFiles = (...files: string[]): void => {
    findFiles.mockImplementation(async (pattern: string) => files.filter((file) => file.split("/").includes(pattern.split("/")[1])).map((file) => vscode.Uri.file(path.join(CONTENT, file))));
};

const message = (name: string, scope: string, suggestion: string): string => `Unknown identifier \`${name}\`.\nUsed inside function ${PROJECT}${scope}.\n Did you mean ${suggestion}`;

afterEach(() => {
    jest.useRealTimers();
    executeCommand.mockReset();
    findFiles.mockReset();
    findFiles.mockResolvedValue([]);
});

describe("imports of a name that the compiler gives relative to the error", () => {
    let extractor: ImportSuggestionExtractor;

    const suggest = async (text: string, document: vscode.TextDocument) => extractor.extractImportSuggestions(text, document);
    const statements = async (text: string, document: vscode.TextDocument): Promise<string[]> => (await suggest(text, document)).map(({ importStatement }) => importStatement);

    beforeEach(() => {
        extractor = new ImportSuggestionExtractor(new ImportFormatter());
        defineOwners({});
        defineFiles();
    });

    it("names the module around the error too, for a module inside it", async () => {
        const text = "M3 := module:\n    N3<public> := module:\n        X<public>:int = 1\n    F():int = X\n";
        defineOwners({ X: ["/M3/N3"], M3: [""] });

        expect(await suggest(message("X", "/M3/F", "N3.X"), documentAt("main.verse", text))).toEqual([expect.objectContaining({ importStatement: "using { M3.N3 }", modulePath: "M3.N3" })]);
    });

    it("writes the full path when two folders have the name", async () => {
        defineOwners({ pq: ["/P/Q"] });
        defineFiles("P/Q/a.verse", "P/Z/Q/b.verse", "P/Z/z.verse");

        expect(await statements(message("pq", "/P/Z/F", "Q.pq"), documentAt("P/Z/z.verse"))).toEqual([`using { ${PROJECT}/P/Q }`]);
    });

    it("writes the full path when another definition has the first name", async () => {
        defineOwners({ pq: ["/P/Q"], Q: ["/Other"] });
        defineFiles("P/Q/a.verse", "P/z.verse");

        expect(await statements(message("pq", "/P/F", "Q.pq"), documentAt("P/z.verse"))).toEqual([`using { ${PROJECT}/P/Q }`]);
    });

    it("writes the full path when an alias of the file has the first name", async () => {
        defineOwners({ pq: ["/P/Q"] });
        defineFiles("P/Q/a.verse", "P/z.verse");

        expect(await statements(message("pq", "/P/F", "Q.pq"), documentAt("P/z.verse", "Q := import(/Verse.org/Random)\n"))).toEqual([`using { ${PROJECT}/P/Q }`]);
    });

    it("restores the start of a module name that the compiler cut", async () => {
        defineOwners({ shop_panel: ["/ShopUI"] });
        defineFiles("ShopUI/panel.verse", "main.verse");

        expect(await statements(message("shop_panel", "/Shop", "UI.shop_panel"), documentAt("main.verse"))).toEqual(["using { ShopUI }"]);
    });

    it("ignores a definition that does not fit the compiler's text, and one whose name only contains the name", async () => {
        defineFiles("Right/UI/a.verse", "UI/a.verse");
        executeCommand.mockResolvedValue(["Right/UI:)panel", "Other:)panel", "UI:)panel_row", "UI:)operator'.panel'"].map((definition) => ({ name: `(${PROJECT}/${definition}` })));

        expect(await statements(message("panel", "/Right/F", "UI.panel"), documentAt("Right/main.verse"))).toEqual([`using { ${PROJECT}/Right/UI }`]);
    });

    it.each([
        ["a module of Epic", "/UnrealEngine.com/Temporary/UI"],
        ["a module that ends with the same letters", `${PROJECT}/GameUI`],
        ["a module that starts with only a part of the scope's name", `${PROJECT}/ShoUI`],
        ["a module inside one that is not around the error", `${PROJECT}/Other/UI`],
    ])("does not take %s for the one in the compiler's text", async (_case, owner) => {
        executeCommand.mockImplementation(async (_command: string, name: string) => (name === "panel" ? [{ name: `(${owner}:)panel` }, { name: `(${PROJECT}/ShopUI:)panel` }] : []));

        expect(await statements(message("panel", "/Shop", "UI.panel"), documentAt("main.verse"))).toEqual(["using { ShopUI }"]);
    });

    it("keeps the compiler's text for a folder module, when only a module with a similar name defines the name", async () => {
        defineOwners({ Combat: ["/GameSystems"] });

        expect(await statements(message("Combat", "/F", "Systems.Combat"), documentAt("main.verse"))).toEqual(["using { Systems }"]);
    });

    it("offers a configured module one time when its relative name could have two meanings", async () => {
        const mapping = { Combat: "Systems" };
        jest.mocked(vscode.workspace.getConfiguration).mockReturnValueOnce({
            get: (key: string, fallback?: unknown) => (key === "behavior.ambiguousImports" ? mapping : fallback),
        } as unknown as vscode.WorkspaceConfiguration);
        defineOwners({ Combat: ["/Systems", "/Features"], Systems: ["/Other"] });

        expect(await statements(message("Combat", "/F", "any of: \nSystems.Combat\nFeatures.Combat"), documentAt("main.verse"))).toEqual(["using { Systems }", "using { Features }"]);
    });

    it("offers each of two modules that fit, and imports neither in bulk", async () => {
        defineOwners({ panel: ["/ShopUI", "/UI"] });
        defineFiles("ShopUI/a.verse", "UI/a.verse", "main.verse");
        const document = documentAt("main.verse");
        const text = message("panel", "/Shop", "UI.panel");

        expect(await suggest(text, document)).toEqual([
            expect.objectContaining({ importStatement: "using { ShopUI }", isOneOfSeveralOwners: true }),
            expect.objectContaining({ importStatement: "using { UI }", isOneOfSeveralOwners: true }),
        ]);
        const diagnostic = { message: text, range: new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, 1)) } as vscode.Diagnostic;
        expect(await extractor.extractImportsFromDiagnostics([diagnostic], document)).toEqual({ paths: [], diagnosticPositionsByPath: new Map(), moduleImports: [] });
    });

    it.each([
        ["a colon body", "M := module:\n    N := module:\n        X<public>:int = 1\n    F():int = X\n", "N", ["M"]],
        ["a braced body", "M := module{\n    N := module{\n        X<public>:int = 1\n    }\n    F():int = X\n}\n", "N", ["M"]],
        ["a body on the line of its head", "M := module{ N := module{ X<public>:int = 1 }\n    F():int = X\n}\n", "M.N", undefined],
    ])("puts the import of an internal module into the module around the error, for %s", async (_case, text, modulePath, moduleChain) => {
        defineOwners({ X: ["/M/N"], M: [""], N: ["/M"] });

        const [suggestion] = await suggest(message("X", "/M/F", "N.X"), documentAt("main.verse", text));

        expect(suggestion.modulePath).toBe(modulePath);
        expect(suggestion.moduleChain).toEqual(moduleChain);
    });

    it("keeps the import at the top when the error is outside the internal module's parent", async () => {
        defineOwners({ X: ["/M/N"], M: [""] });
        const text = "M<public> := module:\n    N := module:\n        X<public>:int = 1\nF():int = X\n";

        const [suggestion] = await suggest(message("X", "/F", "M.N.X"), documentAt("main.verse", text));

        expect(suggestion.importStatement).toBe("using { M.N }");
        expect(suggestion.moduleChain).toBeUndefined();
    });

    it("keeps the compiler's text when nothing defines the name, or the search fails", async () => {
        const text = message("X", "/F", "Shop.X");
        expect(await statements(text, documentAt("main.verse"))).toEqual(["using { Shop }"]);

        executeCommand.mockRejectedValue(new Error("no provider"));
        expect(await statements(text, documentAt("main.verse"))).toEqual(["using { Shop }"]);
    });

    it("keeps the compiler's text when no answer comes in time", async () => {
        jest.useFakeTimers();
        executeCommand.mockReturnValue(new Promise(() => {}));
        const settled = jest.fn();
        const result = statements(message("SlowName", "/F", "Shop.SlowName"), documentAt("main.verse")).finally(settled);

        await jest.advanceTimersByTimeAsync(LOOKUP_LIMIT_MS - 1);
        expect(settled).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(1);

        expect(await result).toEqual(["using { Shop }"]);
    });

    it("makes no lookup for a full path, or for a definition of a later Fortnite version", async () => {
        const document = documentAt("main.verse");
        const later = "Unknown identifier `Shop`. A definition with that name exists but is only available at Fortnite version 41.00 and later. Did you mean UI.Shop";

        expect(await statements("Unknown identifier `player`. Did you forget to specify using { /Verse.org/Simulation }", document)).toEqual(["using { /Verse.org/Simulation }"]);
        expect(await statements(later, document)).toEqual([]);
        expect(executeCommand).not.toHaveBeenCalled();
    });
});

describe("imports of an unknown member, for which the compiler names one module (#607)", () => {
    const ECON = `${PROJECT}/Econ`;
    const SHOP = `${PROJECT}/Shop`;
    const TEXT = `Unknown member \`GetGold\` in \`agent\`.\nUsed inside function ${PROJECT}/F.\n Did you forget to specify using { ${ECON} }`;
    const document = documentAt("main.verse");
    const extractor = new ImportSuggestionExtractor(new ImportFormatter());

    const defineSymbols = (...names: string[]): void => {
        executeCommand.mockImplementation(async (_command: string, query: string) => names.filter((name) => name.includes(query)).map((name) => ({ name })));
    };
    const methodOf = (owner: string): string => `(${owner}:)operator'.GetGold'`;
    const configure = (mapped: string | undefined): void => {
        jest.mocked(vscode.workspace.getConfiguration).mockReturnValueOnce({
            get: (key: string, fallback?: unknown) => (key === "behavior.ambiguousImports" && mapped !== undefined ? { GetGold: mapped } : fallback),
        } as unknown as vscode.WorkspaceConfiguration);
    };
    const suggest = async (mapped?: string, text = TEXT) => {
        configure(mapped);
        return (await extractor.extractImportSuggestions(text, document)).map(({ modulePath, isConfigured, isOneOfSeveralOwners }) => ({ modulePath, isConfigured, isOneOfSeveralOwners }));
    };
    const inBulk = async (mapped?: string): Promise<string[]> => {
        configure(mapped);
        const range = new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, 1));
        return (await extractor.extractImportsFromDiagnostics([{ message: TEXT, range } as vscode.Diagnostic], document)).paths;
    };

    it("offers each module that defines it, the stated one first, and imports none in bulk", async () => {
        defineSymbols(methodOf(SHOP), methodOf(ECON));

        expect(await suggest()).toEqual([
            { modulePath: ECON, isOneOfSeveralOwners: true },
            { modulePath: SHOP, isOneOfSeveralOwners: true },
        ]);
        expect(await inBulk()).toEqual([]);
    });

    it("imports the stated module when only a class has a method of that name too", async () => {
        defineSymbols(methodOf(ECON), `(${SHOP}/till:)GetGold`, `(${SHOP}:)operator'.GetGoldRate'`);

        expect(await suggest()).toEqual([{ modulePath: ECON }]);
        expect(await inBulk()).toEqual([ECON]);
    });

    it.each([
        ["leaves out a class", vscode.SymbolKind.Class, []],
        ["keeps a module", vscode.SymbolKind.Module, [`${SHOP}/till`]],
    ])("%s that defines it as an extension method", async (_case, kind, others) => {
        const answers: Record<string, unknown[]> = { "operator'.GetGold'": [{ name: methodOf(ECON) }, { name: methodOf(`${SHOP}/till`) }], till: [{ name: `(${SHOP}:)till`, kind }] };
        executeCommand.mockImplementation(async (_command: string, name: string) => answers[name] ?? []);

        expect((await suggest()).map(({ modulePath }) => modulePath)).toEqual([ECON, ...others]);
    });

    it("imports the stated module when the server gives no answer", async () => {
        executeCommand.mockRejectedValue(new Error("no provider"));

        expect(await suggest()).toEqual([{ modulePath: ECON }]);
        expect(await inBulk()).toEqual([ECON]);
    });

    it.each([
        ["another module", SHOP, ECON],
        ["the stated module", ECON, SHOP],
    ])("puts a mapping to %s first, and imports it in bulk", async (_case, mapped, other) => {
        defineSymbols(methodOf(ECON), methodOf(SHOP));

        expect(await suggest(mapped)).toEqual([{ modulePath: mapped, isConfigured: true }, expect.objectContaining({ modulePath: other })]);
        expect(await inBulk(mapped)).toEqual([mapped]);
    });

    it("ignores a mapping to a module that does not define it", async () => {
        defineSymbols(methodOf(ECON));

        expect(await suggest(`${PROJECT}/Stale`)).toEqual([{ modulePath: ECON }]);
        expect(await inBulk(`${PROJECT}/Stale`)).toEqual([ECON]);
    });

    it("keeps the mapping when the server gives no answer", async () => {
        expect(await suggest(SHOP)).toEqual([{ modulePath: SHOP, isConfigured: true }, { modulePath: ECON }]);
    });

    it("suggests nothing when no module defines it, whatever the mapping says", async () => {
        expect(await suggest(SHOP, `Unknown member \`GetGold\` in \`agent\`.\nUsed inside function ${PROJECT}/F.\n`)).toEqual([]);
    });
});

describe("SymbolLookup", () => {
    it("asks for each name one time in a pass", async () => {
        defineOwners({ X: ["/A"] });
        const symbols = new SymbolLookup();

        expect(await Promise.all([symbols.ownersOf("X"), symbols.ownersOf("X")])).toEqual([[`${PROJECT}/A`], [`${PROJECT}/A`]]);
        await symbols.ownersOf("X");

        expect(executeCommand).toHaveBeenCalledTimes(1);
    });

    it("searches the folders of a module one time for all the names from it", async () => {
        defineOwners({ shop_a: ["/ShopUI"], shop_b: ["/ShopUI"] });
        defineFiles("ShopUI/panel.verse", "main.verse");
        const extractor = new ImportSuggestionExtractor(new ImportFormatter());
        const symbols = new SymbolLookup();

        const results = await Promise.all(["shop_a", "shop_b"].map((name) => extractor.extractImportSuggestions(message(name, "/F", `ShopUI.${name}`), documentAt("main.verse"), symbols)));

        expect(results.map(([{ importStatement }]) => importStatement)).toEqual(["using { ShopUI }", "using { ShopUI }"]);
        expect(findFiles).toHaveBeenCalledTimes(1);
    });

    it("gives a name more time while the server answers the names before it", async () => {
        jest.useFakeTimers();
        const answers: Record<string, () => void> = {};
        executeCommand.mockImplementation((_command: string, name: string) => new Promise((resolve) => (answers[name] = () => resolve([{ name: `(${PROJECT}/A:)${name}` }]))));
        const symbols = new SymbolLookup();
        const common = symbols.ownersOf("Common");
        const rare = symbols.ownersOf("Rare");

        await jest.advanceTimersByTimeAsync(LOOKUP_LIMIT_MS - 1);
        answers.Common();
        await jest.advanceTimersByTimeAsync(LOOKUP_LIMIT_MS - 1);
        answers.Rare();

        expect(await Promise.all([common, rare])).toEqual([[`${PROJECT}/A`], [`${PROJECT}/A`]]);
    });

    it("waits for a request that an earlier pass left open", async () => {
        jest.useFakeTimers();
        let answer: (symbols: unknown[]) => void = () => {};
        executeCommand.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));

        const first = new SymbolLookup().ownersOf("Late");
        await jest.advanceTimersByTimeAsync(LOOKUP_LIMIT_MS);
        expect(await first).toBeUndefined();

        const second = new SymbolLookup().ownersOf("Late");
        answer([{ name: `(${PROJECT}/A:)Late` }]);

        expect(await second).toEqual([`${PROJECT}/A`]);
        expect(executeCommand).toHaveBeenCalledTimes(1);
    });
});
