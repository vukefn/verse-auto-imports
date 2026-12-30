import { lines } from "./conversionCases";
import { findEpicServer } from "./epicServer";
import { autoImport, ExtensionEdit, optimizeImports, replaceWithQualifiedName } from "./extensionEdits";
import { CompileResult, compileVerse } from "./verseCompiler";
import { PROJECT_VERSE_PATH, VerseSources } from "./verseProject";
import { CompileError } from "./verseServer";

const EDITS = { "auto-import": autoImport, "Optimize Imports": optimizeImports, "Replace with": replaceWithQualifiedName } satisfies Record<string, ExtensionEdit>;
type EditName = keyof typeof EDITS;

/** The edits that add a missing import. */
const IMPORT_EDITS: EditName[] = ["auto-import", "Optimize Imports"];

/**
 * A project that compiles without errors once the edit is made. Before the
 * edit, its only errors may be ones the extension reads, so every error after
 * the edit is one that the edit made or did not fix.
 */
interface ImportEditCase {
    name: string;
    main: string;
    /** The file that holds `main`, `main.verse` unless given. */
    editedFile?: string;
    otherFiles?: VerseSources;
    /** What UEFN generates for the project's assets. */
    assetsDigest?: string;
    /** IMPORT_EDITS unless given: auto-import does nothing in a file that compiles. */
    edits?: EditName[];
    /**
     * The issue that fixes this case, for each edit that fails today. The
     * command then expects the errors, and fails once they are gone.
     */
    knownFailures?: Partial<Record<EditName, number>>;
}

/** `player_ui` is also a class in `/UnrealEngine.com/Temporary/UI`, so its import must stay above that one. */
const PLAYER_UI: VerseSources = { "player_ui/health_bar.verse": lines("health_bar<public> := class<concrete>:", "    Health<public>:float = 100.0") };

const DEVICE = ["", "test_device := class(creative_device):", "    Roll():float = GetRandomFloat(0.0, 1.0)"];
const DEVICE_WITH_BAR = [...DEVICE, "    Bar:health_bar = health_bar{}"];

/** A texture one folder deep and one two folders deep, as UEFN declares them. */
const ASSETS_DIGEST = lines(
    "using { /Verse.org/Assets }",
    `Icons<scoped {${PROJECT_VERSE_PATH}}> := module:`,
    `    coin<scoped {${PROJECT_VERSE_PATH}}>:texture = external {}`,
    `    Large<scoped {${PROJECT_VERSE_PATH}}> := module:`,
    `        trophy<scoped {${PROJECT_VERSE_PATH}}>:texture = external {}`,
);

const GET_GOLD = lines("using { /Verse.org/Simulation }", "(A:agent).GetGold<public>():int = 1");

const CASES: ImportEditCase[] = [
    {
        name: "project folder that shares its name with a class of a later import",
        main: lines("using { player_ui }", "using { /Fortnite.com/Devices }", "using { /UnrealEngine.com/Temporary/UI }", ...DEVICE_WITH_BAR),
        otherFiles: PLAYER_UI,
    },
    {
        name: "the same project folder, with no import missing",
        main: lines(
            "using { player_ui }",
            "using { /UnrealEngine.com/Temporary/UI }",
            "using { /Fortnite.com/Devices }",
            "",
            "test_device := class(creative_device):",
            "    Bar:health_bar = health_bar{}",
        ),
        otherFiles: PLAYER_UI,
        edits: ["Optimize Imports"],
    },
    {
        name: "only absolute imports",
        main: lines("using { /UnrealEngine.com/Temporary/Diagnostics }", "using { /Fortnite.com/Devices }", ...DEVICE),
    },
    {
        name: "only relative imports",
        main: lines("using { player_ui }", "using { arena }", "", "round := class:", "    Bar:health_bar = health_bar{}", "    Size:int = ArenaSize", "    Roll():float = GetRandomFloat(0.0, 1.0)"),
        otherFiles: { ...PLAYER_UI, "arena/arena.verse": lines("ArenaSize<public>:int = 10") },
    },
    {
        name: "absolute and relative imports",
        main: lines("using { /Fortnite.com/Devices }", "using { player_ui }", "using { /UnrealEngine.com/Temporary/Diagnostics }", ...DEVICE_WITH_BAR),
        otherFiles: PLAYER_UI,
    },
    {
        name: "the three using styles",
        main: lines("using { /Fortnite.com/Devices }", "using. /UnrealEngine.com/Temporary/Diagnostics", "using:", "    player_ui", ...DEVICE_WITH_BAR),
        otherFiles: PLAYER_UI,
    },
    {
        name: "comments between the imports",
        main: lines(
            "# Devices",
            "using { /Fortnite.com/Devices } # creative_device",
            "",
            "# Project",
            "using { player_ui }",
            "<# Logs,",
            "   for later #>",
            "using { /UnrealEngine.com/Temporary/Diagnostics }",
            ...DEVICE_WITH_BAR,
        ),
        otherFiles: PLAYER_UI,
    },
    {
        name: "CRLF line ends",
        main: lines("using { /Fortnite.com/Devices }", "using { player_ui }", ...DEVICE_WITH_BAR).replace(/\n/g, "\r\n"),
        otherFiles: PLAYER_UI,
    },
    {
        name: "error on a using line, which needs the new import above it",
        main: lines("using { /Fortnite.com/Devices }", "using { Random }", ...DEVICE),
    },
    {
        name: "error on a using line, which needs an import below it",
        main: lines("using { Random }", "using { /Verse.org }", "", "round := class:", "    Roll():float = GetRandomFloat(0.0, 1.0)"),
        edits: ["Optimize Imports"],
    },
    {
        name: "error after the closing brace of a using clause, which must stay above the new import",
        main: lines("using { economy }", "using {", "    shop", "}; ItemCount:int = ToolCount + ShopSize"),
        otherFiles: {
            "economy/economy.verse": lines("shop<public> := module:", "    ShopSize<public>:int = 1"),
            "tools/tools.verse": lines("ToolCount<public>:int = 2", "shop<public> := module:", "    Price<public>:int = 3"),
        },
    },
    {
        name: "error in a braced class that starts on the closing line of a using clause",
        main: lines("using {", "    player_ui", "}; test_device := class(creative_device) {", "    Bar:health_bar = health_bar{}", "}"),
        otherFiles: PLAYER_UI,
    },
    {
        name: "asset in a folder and asset in a folder below it",
        main: lines("using { /Verse.org/Assets }", "", "reward := class:", "    First():texture = coin", "    Second():texture = trophy"),
        assetsDigest: ASSETS_DIGEST,
    },
    {
        name: "type that two imported modules declare",
        main: lines("using { /Verse.org/SpatialMath }", "using { /UnrealEngine.com/Temporary/SpatialMath }", "", "marker := class:", "    Position:vector3 = vector3{}"),
        edits: ["Replace with"],
    },
    {
        name: "public module inside the module of the error",
        main: lines("Outer := module:", "    Inner<public> := module:", "        InnerValue<public>:int = 1", "", "    Read():int = InnerValue"),
    },
    {
        name: "internal module inside the module of the error",
        main: lines("Outer := module:", "    Inner := module:", "        InnerValue<public>:int = 1", "", "    Read():int = InnerValue"),
    },
    {
        name: "internal module inside a braced module",
        main: lines("Outer := module", "{", "    Inner := module", "    {", "        InnerValue<public>:int = 1", "    }", "", "    Read():int = InnerValue", "}"),
    },
    {
        name: "folder that shares its name with a folder beside the edited file",
        editedFile: "P/Z/main.verse",
        main: lines("Read():int = OuterValue"),
        otherFiles: { "P/Q/outer.verse": lines("OuterValue<public>:int = 1"), "P/Z/Q/inner.verse": lines("InnerValue<public>:int = 2") },
    },
    {
        name: "module whose name starts with the name of the function that needs it",
        main: lines("Shop():void =", "    Panel := shop_panel{}"),
        otherFiles: { "ShopUI/shop_panel.verse": lines("shop_panel<public> := class:", "    Title<public>:int = 1") },
    },
    {
        name: "member that one module defines, and two classes of another module too",
        main: lines("using { /Verse.org/Simulation }", "", "Read(A:agent):int = A.GetGold()"),
        otherFiles: {
            "Econ/gold.verse": GET_GOLD,
            "Shop/till.verse": lines("till<public> := class:", "    GetGold<public>():int = 2", "vault<public> := class:", "    (T:till).GetGold<public>():int = 3"),
        },
    },
];

const server = findEpicServer();

const TESTS = CASES.flatMap(({ name, main, editedFile = "main.verse", otherFiles, assetsDigest, edits = IMPORT_EDITS, knownFailures = {} }) => {
    const compile = (text: string): Promise<CompileResult> => compileVerse(server, { ...otherFiles, [editedFile]: text }, assetsDigest);
    const files = [...Object.keys(otherFiles ?? {}), editedFile];
    let before: Promise<CompileResult> | undefined;
    const compileBefore = (): Promise<CompileResult> => (before ??= compile(main));
    return edits.map((edit) => ({ name, edit, main, editedFile, files, compile, compileBefore, issue: knownFailures[edit] }));
});

// `npm run test:compile` sets the limits: four at a time, because each server
// keeps a core busy, and time for two compiles of up to a minute each.
//
// Concurrent, because nearly all of the time is spent waiting for the server,
// and in one list, because jest runs `describe` blocks one after another.
test.concurrent.each(TESTS)("$name: $edit", async ({ edit, main, editedFile, files, compile, compileBefore, issue }) => {
    const before = await compileBefore();
    const invalid = before.errors.filter(({ message }) => !/Did you forget to specify|Did you mean \w+\.|could be one of many types/.test(message));
    if (invalid.length > 0) {
        throw new Error(`The case is wrong: before the edit it has errors that the extension does not read\n${report(editedFile, main, invalid)}`);
    }

    const edited = await EDITS[edit](main, { ...before, editedFile, files });
    if (edited === main) {
        throw new Error(`${edit} changed nothing, so there is no result to compile`);
    }

    const { errors: after } = await compile(edited);
    if (issue === undefined && after.length > 0) {
        throw new Error(`${edit} left the project with errors\n${report(editedFile, edited, after)}`);
    }
    if (issue !== undefined && after.length === 0) {
        throw new Error(`This case is marked as failing until #${issue}, and it passes now. Remove the mark.`);
    }
});

function report(editedFile: string, main: string, errors: readonly CompileError[]): string {
    return [...errors.map(({ file, code, message, range }) => `${file}:${range.start.line + 1} ${code} ${message}`), "", `${editedFile}:`, main].join("\n");
}
