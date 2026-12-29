import * as path from "path";
import * as vscode from "vscode";
import { sameFsSegment } from "../../services/pathCasing";
import { PresentMeanings, presentMeanings } from "../PresentModules";
import { SymbolLookup } from "../SymbolLookup";
import { clearFiles, CONTENT_FOLDER, serveFiles, showDocuments, unsavedDocument } from "./projectFiles";

const PROJECT = "/mygame@fortnite.com/mygame";
const SHOP = "Shop<public> := module:\n    Count<public>:int = 1\n";
const NOTHING = "Count<public>:int = 1\n";

describe("presentMeanings", () => {
    let files: Record<string, string>;
    /** The scopes outside the project that define a name. Undefined when the server does not answer. */
    let owners: Record<string, string[]> | undefined;

    beforeEach(() => {
        files = {};
        owners = {};
        serveFiles(files);
        jest.mocked(vscode.commands.executeCommand).mockImplementation(async (_command, name) => {
            if (!owners) throw new Error("No answer");
            return (owners[name as string] ?? []).map((scope) => ({ name: `(${scope}:)${name}` }));
        });
        jest.mocked(vscode.extensions.getExtension).mockReturnValue({} as vscode.Extension<unknown>);
    });

    afterEach(() => {
        clearFiles();
        jest.mocked(vscode.commands.executeCommand).mockReset().mockResolvedValue(undefined);
        (vscode.extensions.getExtension as jest.Mock).mockReset();
    });

    /** What the reference of the last line means in a file of the folder `Systems/Economy`. */
    async function meaningOf(...lines: string[]): Promise<PresentMeanings | undefined> {
        const document = { getText: () => lines.join("\n") } as unknown as vscode.TextDocument;
        const reference = /\{ (.*) \}/.exec(lines[lines.length - 1])![1];
        const project = { versePath: PROJECT, contentFolder: path.normalize(CONTENT_FOLDER) };
        return (await presentMeanings(document, () => [{ reference, line: lines.length - 1 }], `${PROJECT}/Systems/Economy`, project, new SymbolLookup()))[0];
    }
    const modulesOf = async (...lines: string[]) => (await meaningOf(...lines))?.modules.filter(({ isDeclared }) => isDeclared).map((module) => module.path.replace(PROJECT, ""));

    it.each<[string, Record<string, string>, string[]]>([
        ["a folder beside the file", { "Systems/Economy/Shop/a.verse": NOTHING }, ["/Systems/Economy/Shop"]],
        ["a folder with an empty file", { "Shop/a.verse": "" }, ["/Shop"]],
        ["a folder with files only below it", { "Shop/Stock/a.verse": NOTHING }, ["/Shop"]],
        ["a folder without Verse files", { "Shop/notes.txt": "" }, []],
        ["a folder in another spelling", { "shop/a.verse": NOTHING }, []],
        ["a folder that is not around the file", { "Other/Shop/a.verse": NOTHING }, []],
        ["a module in a file of the file's folder", { "Systems/Economy/a.verse": SHOP }, ["/Systems/Economy/Shop"]],
        ["a module in a file of a folder around it", { "a.verse": SHOP }, ["/Shop"]],
        ["a module in a comment", { "a.verse": "<#\n" + SHOP + "#>\n" }, []],
        ["a folder and a module of one path", { "Shop/a.verse": NOTHING, "a.verse": SHOP }, ["/Shop"]],
        ["two folders around the file", { "Shop/a.verse": NOTHING, "Systems/Shop/a.verse": NOTHING }, ["/Systems/Shop", "/Shop"]],
        ["an alias in another file", { "Systems/Economy/a.verse": `Shop := import(${PROJECT}/Other/Store)`, "Other/Store/a.verse": NOTHING }, ["/Other/Store"]],
        ["the assets that UEFN generated", { "../Digests/mygame-Assets.digest.verse": `# Verse path: ${PROJECT}\n${SHOP}` }, ["/Shop"]],
        ["the assets that UEFN generated before 44.00", { "../Digests/mygame-Assets/Assets.digest.verse": `# Module import path: ${PROJECT}/Shop\n${SHOP}` }, ["/Shop"]],
        ["the assets of another project", { "../Digests/other-Assets.digest.verse": `# Verse path: /other@fortnite.com/other\n${SHOP}` }, []],
    ])("reads %s", async (_name, present, expected) => {
        Object.assign(files, present);

        expect(await modulesOf("using { Shop }")).toEqual(expected);
    });

    it("follows the names of a dotted reference through folders and files", async () => {
        Object.assign(files, { "Arena/arena.verse": "Rooms := module:\n    Lobby := module:\n        Size:int = 1\n" });

        expect(await modulesOf("using { Arena.Rooms.Lobby }")).toEqual(["/Arena/Rooms/Lobby"]);
        expect(await meaningOf("using { Arena.Rooms.Attic }")).toEqual({ modules: [{ path: `${PROJECT}/Arena/Rooms/Attic`, isDeclared: false }], others: [] });
    });

    it("sees what the imports above the line bring in, and not the ones below", async () => {
        Object.assign(files, { "Other/Near/Shop/a.verse": NOTHING });
        const relative = ["using { Other }", "using { Near }"];

        expect(await modulesOf(`using { ${PROJECT}/Other/Near }`, "using { Shop }")).toEqual(["/Other/Near/Shop"]);
        expect(await modulesOf(...relative, "using { Shop }")).toEqual(["/Other/Near/Shop"]);
        expect(await modulesOf("using { Other }", "using { Shop }")).toEqual([]);
        const document = { getText: () => ["using { Shop }", ...relative].join("\n") } as unknown as vscode.TextDocument;
        const project = { versePath: PROJECT, contentFolder: path.normalize(CONTENT_FOLDER) };
        expect(await presentMeanings(document, () => [{ reference: "Shop", line: 0 }], PROJECT, project, new SymbolLookup())).toEqual([{ modules: [], others: [] }]);
    });

    it("takes the modules outside the project from the server", async () => {
        Object.assign(files, { "UI/a.verse": NOTHING });
        owners = { UI: ["/Fortnite.com", "/UnrealEngine.com/Temporary"] };

        expect(await modulesOf("using { UI }")).toEqual(["/UI"]);
        expect(await modulesOf("using { /Fortnite.com }", "using { UI }")).toEqual(["/UI", "/Fortnite.com/UI"]);
        owners = undefined;
        expect(await meaningOf("using { /Fortnite.com }", "using { UI }")).toBeUndefined();
    });

    it.each([
        ["Shop<public> := class:", true],
        ["Shop(Count:int):int = Count", true],
        [`(${PROJECT}/Systems:)Shop := class:`, true],
        ["var<private> Shop:int = 1", true],
        ["@editable Shop:int = 1", true],
        ["@slider (float) { MinValue := option { 0.0 } } Shop:float = 1.0", true],
        ["(Item:item).Shop():void = {}", false],
        ["@native (Item:item).Shop():void = {}", false],
        ["Shop := module:", false],
        ["ShopCount:int = 1", false],
        ["# Shop:int = 1", false],
    ])("tells whether %s is a definition that is no module: %s", async (definition, isOther) => {
        Object.assign(files, { "Systems/a.verse": definition });

        expect((await meaningOf("using { Shop }"))?.others).toEqual(isOther ? [`${PROJECT}/Systems/Shop`] : []);
    });

    it.each<[string, Record<string, string>, string[]]>([
        ["a class", { "Other/a.verse": "Near := module:\n    Shop := class:\n        Count:int = 1\n" }, ["Shop"]],
        ["a class in a second part of the module", { "Other/Near/a.verse": NOTHING, "Other/a.verse": "Near := module {\n    Shop := class {}\n}\n" }, ["Shop"]],
        ["an asset class", { "../Digests/mygame-Assets.digest.verse": `Other := module:\n    Near := module:\n        (${PROJECT}/Other/Near:)Shop<scoped {${PROJECT}}> := class:\n` }, ["Shop"]],
        ["a field of a class", { "Other/a.verse": "Near := module:\n    store := class:\n        Shop:int = 1\n" }, []],
        ["a definition after the module", { "Other/a.verse": "Near := module:\n    Count:int = 1\nShop:int = 1\n" }, []],
    ])("looks for other definitions in an imported module: %s", async (_name, present, expected) => {
        Object.assign(files, present);

        expect((await meaningOf(`using { ${PROJECT}/Other/Near }`, "using { Shop }"))?.others).toEqual(expected.map((name) => `${PROJECT}/Other/Near/${name}`));
    });

    it("does not declare the target of an alias that is gone", async () => {
        Object.assign(files, { "Other/a.verse": `Near := module:\n    Shop := import(${PROJECT}/Gone)\n` });

        expect((await meaningOf(`using { ${PROJECT}/Other/Near }`, "using { Shop }"))?.modules).toEqual([{ path: `${PROJECT}/Gone`, isDeclared: false }]);
    });

    it("cannot tell a meaning while the brackets of a file do not match", async () => {
        Object.assign(files, { "a.verse": "Near := module {\n" });

        expect(await meaningOf("using { Shop }")).toBeUndefined();
    });

    it("follows an alias after the first name of a reference", async () => {
        Object.assign(files, { "Other/a.verse": `Shop := import(${PROJECT}/Store)\n`, "Store/Shelf/a.verse": NOTHING });

        expect(await modulesOf("using { Other.Shop.Shelf }")).toEqual(["/Store/Shelf"]);
    });

    it("reads an unsaved file once when the editor has its path in another case", async () => {
        const isCaseSensitive = !sameFsSegment("a", "A");
        Object.assign(files, { "Other/Shop.verse": SHOP });
        showDocuments(unsavedDocument("other/shop.verse", NOTHING));

        expect(await modulesOf("using { Other }", "using { Shop }")).toEqual(isCaseSensitive ? ["/Other/Shop"] : []);
    });

    it("follows an alias inside a module", async () => {
        Object.assign(files, { "Other/a.verse": `Near := module:\n    Shop := import(${PROJECT}/Store)\n`, "Store/a.verse": NOTHING });

        expect(await modulesOf(`using { ${PROJECT}/Other/Near }`, "using { Shop }")).toEqual(["/Store"]);
    });

    it("takes the unsaved text of the editor, and the disk for a file without unsaved changes", async () => {
        Object.assign(files, { "a.verse": SHOP, "b.verse": NOTHING });
        const saved = { ...unsavedDocument("a.verse", NOTHING), isDirty: false };
        showDocuments(saved);
        expect(await modulesOf("using { Shop }")).toEqual(["/Shop"]);

        showDocuments(unsavedDocument("a.verse", NOTHING));
        expect(await modulesOf("using { Shop }")).toEqual([]);

        showDocuments(unsavedDocument("a.verse", NOTHING), unsavedDocument("Systems/b.verse", SHOP));
        expect(await modulesOf("using { Shop }")).toEqual(["/Systems/Shop"]);
    });

    it("counts a folder that only a file with unsaved changes still has", async () => {
        showDocuments(unsavedDocument("Systems/Shop/a.verse", NOTHING));

        expect(await modulesOf("using { Shop }")).toEqual(["/Systems/Shop"]);
    });

    it("tells nothing when a file that can declare the module cannot be read", async () => {
        Object.assign(files, { "a.verse": SHOP, "Other/b.verse": NOTHING });
        const read = jest.mocked(vscode.workspace.fs.readFile).getMockImplementation()!;
        jest.mocked(vscode.workspace.fs.readFile).mockImplementation(async (uri) => {
            if (uri.fsPath.endsWith("a.verse")) throw new Error("EBUSY");
            return read(uri);
        });

        expect(await meaningOf("using { Shop }")).toBeUndefined();
    });

    it("reads again when a file changes in the editor meanwhile", async () => {
        Object.assign(files, { "a.verse": NOTHING });
        const meaning = modulesOf("using { Shop }");
        showDocuments(unsavedDocument("a.verse", SHOP));

        expect(await meaning).toEqual(["/Shop"]);
    });

    it("tells nothing while the files keep on changing", async () => {
        Object.assign(files, { "a.verse": SHOP });
        let version = 0;
        const read = jest.mocked(vscode.workspace.fs.readDirectory).getMockImplementation()!;
        jest.mocked(vscode.workspace.fs.readDirectory).mockImplementation(async (uri) => {
            showDocuments({ ...unsavedDocument("b.verse", NOTHING), version: ++version });
            return read(uri);
        });

        expect(await meaningOf("using { Shop }")).toBeUndefined();
    });
});
