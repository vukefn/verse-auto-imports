import { ConvertedFile, convertFiles, FileConversion } from "./liveConversion";
import { findEpicServer } from "./epicServer";
import { compileVerse } from "./verseCompiler";
import { PROJECT_VERSE_PATH, VerseSources } from "./verseProject";
import { CompileError } from "./verseServer";

const PROJECT = PROJECT_VERSE_PATH;

const SHELF = lines("Shelf<public> := module:", "    ShelfCount<public>:int = 1");
const SHELF_GONE = lines("OldCount<public>:int = 1");

/** The modules that the cases import. Two carry the names of Epic's own. */
const MODULES: VerseSources = {
    "Other/SpatialMath/module.verse": lines("OtherMath<public>:int = 1"),
    "Other/UI/module.verse": lines("OtherUI<public>:int = 1"),
    // `player_ui` is also a class in `/UnrealEngine.com/Temporary/UI`.
    "player_ui/health_bar.verse": lines("health_bar<public> := class<concrete>:", "    Health<public>:float = 100.0"),
    "Arena/arena.verse": lines("Rooms<public> := module:", "    Lobby<public> := module:", "        LobbySize<public>:int = 1"),
    "Quoted/quoted.verse": lines(
        "S'x y'<public> := module:",
        "    Spaced<public>:int = 1",
        "S'a.b'<public> := module:",
        "    Dotted<public>:int = 1",
        "S'x;y'<public> := module:",
        "    Split<public>:int = 1",
    ),
    "Game/Systems/Combat/combat.verse": lines("Damage<public>:int = 1"),
    "Game/Items/items.verse": lines("ItemCount<public>:int = 1"),
    "Game/Rules/rules.verse": lines("RuleCount<public>:int = 1"),
    "Levels/levels.verse": lines("LevelCount<public>:int = 1"),
    "Moving/Old/old.verse": SHELF,
    "Moving/New/new.verse": SHELF_GONE.replace("Old", "New"),
    "Late/Old/old.verse": lines("Crate<public> := module:", "    CrateCount<public>:int = 1"),
    "Late/New/new.verse": lines("LateCount<public>:int = 1"),
    "Disk/Old/old.verse": lines("Barrel<public> := module:", "    BarrelCount<public>:int = 1"),
    "Disk/Old/rest.verse": lines("RestCount<public>:int = 1"),
    "Disk/New/new.verse": lines("DiskCount<public>:int = 1"),
    "Git/Old/old.verse": lines("Basket<public> := module:", "    BasketCount<public>:int = 1"),
    "Git/New/new.verse": lines("GitCount<public>:int = 1"),
    "Twin/Twins/twins.verse": lines("First<public>:int = 1"),
    "Twin/Side/side.verse": lines("SideCount<public>:int = 1"),
    "Hut/Attic/attic.verse": lines("AtticCount<public>:int = 1"),
    "Den/Lair/lair.verse": lines("LairCount<public>:int = 1"),
    "Shop/shop.verse": lines("RootShop<public>:int = 1"),
    // The server lists no alias, and a scan of the open file does not see these.
    "Aliases/aliases.verse": lines(`SpacedAlias := import(${PROJECT}/Quoted/S'x y')`, `SplitAlias := import(${PROJECT}/Quoted/S'x;y')`),
    "Near/Shop/shop.verse": lines("NearShop<public>:int = 1"),
};

/** A file whose imports are all converted. The file must compile after it, unless `errorCodes` says otherwise. */
interface ConversionCase extends Omit<FileConversion, "file" | "typed"> {
    name: string;
    /** The folder of the file, the `Content` folder itself unless given. */
    folder?: string;
    text: string;
    /** The file before the user typed `text` over it. */
    before?: string;
    /** Other files that the user types over just before the conversion. */
    typedElsewhere?: VerseSources;
    /** The import block after the conversion. The text as it was when left out. */
    becomes?: string;
    /** For each import that is left as it was, a part of the reason. */
    declined?: RegExp[];
    /** The paths offered for an ambiguous import. */
    offered?: string[];
    /** The errors that the file has before and after it. */
    errorCodes?: number[];
}

const CASES: ConversionCase[] = [
    {
        name: "a module that an Epic import brings in, not the project's SpatialMath",
        to: "absolute",
        text: lines("using { /Verse.org }", "using { SpatialMath }", "", "CaseA:vector3 = vector3{}"),
        becomes: lines("using { /Verse.org }", "using { /Verse.org/SpatialMath }", "", "CaseA:vector3 = vector3{}"),
    },
    {
        name: "a module that an Epic import brings in, not the project's UI",
        to: "absolute",
        text: lines("using { /Fortnite.com }", "using { UI }"),
        becomes: lines("using { /Fortnite.com }", "using { /Fortnite.com/UI }"),
    },
    {
        name: "a module of Epic's that the project has no namesake of",
        to: "absolute",
        text: lines("using { /Fortnite.com }", "using { Devices }", "", "case_c := class(creative_device) {}"),
        becomes: lines("using { /Fortnite.com }", "using { /Fortnite.com/Devices }", "", "case_c := class(creative_device) {}"),
    },
    {
        name: "a project folder whose bare name is a class of an import above it",
        to: "relative",
        text: lines("using { /UnrealEngine.com/Temporary/UI }", `using { ${PROJECT}/player_ui }`, "", "case_d := class:", "    Bar:health_bar = health_bar{}"),
        declined: [/'player_ui' could also mean \/UnrealEngine\.com\/Temporary\/UI\/player_ui\./],
    },
    {
        name: "a folder at the root, in each style, with a comment",
        to: "absolute",
        text: lines("using { player_ui } # bars", "using. Levels", "", "case_e := class:", "    Bar:health_bar = health_bar{}", "CaseELevels:int = LevelCount"),
        becomes: lines(`using { ${PROJECT}/player_ui } # bars`, `using. ${PROJECT}/Levels`, "", "case_e := class:", "    Bar:health_bar = health_bar{}", "CaseELevels:int = LevelCount"),
    },
    {
        name: "a module declared inside another one",
        to: "absolute",
        text: lines("using { Arena.Rooms.Lobby }", "", "CaseF:int = LobbySize"),
        becomes: lines(`using { ${PROJECT}/Arena/Rooms/Lobby }`, "", "CaseF:int = LobbySize"),
    },
    {
        name: "a module below the file's folder, one beside it and the folder itself",
        to: "absolute",
        folder: "Game/Systems",
        text: lines("using { Combat }", "using { Items }", "using { Systems }", "", "CaseG:int = Damage + ItemCount"),
        becomes: lines(`using { ${PROJECT}/Game/Systems/Combat }`, `using { ${PROJECT}/Game/Items }`, `using { ${PROJECT}/Game/Systems }`, "", "CaseG:int = Damage + ItemCount"),
    },
    {
        name: "names with a quoted space and a quoted dot",
        to: "absolute",
        text: lines("using { Quoted.S'x y' }", "using { Quoted.S'a.b' }", "", "CaseH:int = Spaced + Dotted"),
        becomes: lines(`using { ${PROJECT}/Quoted/S'x y' }`, `using { ${PROJECT}/Quoted/S'a.b' }`, "", "CaseH:int = Spaced + Dotted"),
    },
    {
        name: "an alias of a quoted path with a space or a semicolon",
        to: "absolute",
        folder: "Aliases",
        confirms: true,
        text: lines("using { SpacedAlias }", "using { SplitAlias }", "", "CaseI:int = Spaced + Split"),
        becomes: lines(`using { ${PROJECT}/Quoted/S'x y' }`, `using { ${PROJECT}/Quoted/S'x;y' }`, "", "CaseI:int = Spaced + Split"),
    },
    {
        name: "an alias after a comma, which is no statement of Verse",
        to: "absolute",
        folder: "Comma",
        text: lines("CaseJ:int = 1, ShopAlias := import(/Verse.org/Random)", "using { ShopAlias }"),
        declined: [/Verse compiler/],
        errorCodes: [3560, 3506],
    },
    {
        name: "a name that two modules around the file have, with one picked",
        to: "absolute",
        folder: "Near",
        text: lines("using { Shop }", "", "CaseK:int = NearShop"),
        becomes: lines(`using { ${PROJECT}/Near/Shop }`, "", "CaseK:int = NearShop"),
        pick: `${PROJECT}/Near/Shop`,
        offered: [`${PROJECT}/Near/Shop`, `${PROJECT}/Shop`],
    },
    {
        name: "a name of nothing",
        to: "absolute",
        text: lines("using { NoSuchModule }"),
        declined: [/Verse compiler: .*NoSuchModule/],
        errorCodes: [3506],
    },
    {
        name: "a folder at the root and a module inside another one, in each style",
        to: "relative",
        text: lines(`using { ${PROJECT}/Levels } # counts`, `using. ${PROJECT}/Arena/Rooms/Lobby`, "", "CaseM:int = LevelCount + LobbySize"),
        becomes: lines("using { Levels } # counts", "using. Arena.Rooms.Lobby", "", "CaseM:int = LevelCount + LobbySize"),
    },
    {
        name: "a module below the file's folder and the folder itself, but not one beside it that has the name of a module of Epic's",
        to: "relative",
        folder: "Game/Systems",
        text: lines(`using { ${PROJECT}/Game/Systems/Combat }`, `using { ${PROJECT}/Game/Items }`, `using { ${PROJECT}/Game/Systems }`, "", "CaseN:int = Damage + ItemCount"),
        becomes: lines("using { Combat }", `using { ${PROJECT}/Game/Items }`, "using { Systems }", "", "CaseN:int = Damage + ItemCount"),
        declined: [/'Items' could also mean \/Fortnite\.com\/Items\./],
    },
    {
        name: "names with a quoted space and a quoted dot, to relative",
        to: "relative",
        text: lines(`using { ${PROJECT}/Quoted/S'x y' }`, `using { ${PROJECT}/Quoted/S'a.b' }`, "", "CaseO:int = Spaced + Dotted"),
        becomes: lines("using { Quoted.S'x y' }", "using { Quoted.S'a.b' }", "", "CaseO:int = Spaced + Dotted"),
    },
    {
        name: "one wrong import among right ones",
        to: "relative",
        text: lines(
            "using { /UnrealEngine.com/Temporary/UI }",
            `using { ${PROJECT}/Levels }`,
            `using { ${PROJECT}/player_ui }`,
            `using { ${PROJECT}/Arena/Rooms/Lobby }`,
            "",
            "case_p := class:",
            "    Bar:health_bar = health_bar{}",
            "CasePSize:int = LobbySize + LevelCount",
        ),
        becomes: lines(
            "using { /UnrealEngine.com/Temporary/UI }",
            "using { Levels }",
            `using { ${PROJECT}/player_ui }`,
            "using { Arena.Rooms.Lobby }",
            "",
            "case_p := class:",
            "    Bar:health_bar = health_bar{}",
            "CasePSize:int = LobbySize + LevelCount",
        ),
        declined: [/could also mean/],
    },
    {
        name: "a module of a sibling folder",
        to: "relative",
        folder: "Game/Systems",
        text: lines(`using { ${PROJECT}/Game/Rules }`, "", "CaseS:int = RuleCount"),
        becomes: lines("using { Rules }", "", "CaseS:int = RuleCount"),
    },
    {
        name: "a name that means another module since the edit just before",
        to: "absolute",
        before: lines("using { /Fortnite.com }", "using { UI }"),
        text: lines("using { /UnrealEngine.com/Temporary }", "using { UI }"),
        becomes: lines("using { /UnrealEngine.com/Temporary }", "using { /UnrealEngine.com/Temporary/UI }"),
    },
    {
        name: "a module that just moved, by edits of two other files",
        to: "absolute",
        folder: "Moving",
        typedElsewhere: { "Moving/Old/old.verse": SHELF_GONE, "Moving/New/new.verse": SHELF },
        text: lines(`using { ${PROJECT}/Moving/Old }`, `using { ${PROJECT}/Moving/New }`, "using { Shelf }", "", "CaseW:int = ShelfCount"),
        becomes: lines(`using { ${PROJECT}/Moving/Old }`, `using { ${PROJECT}/Moving/New }`, `using { ${PROJECT}/Moving/New/Shelf }`, "", "CaseW:int = ShelfCount"),
    },
    {
        name: "a folder whose name another file just took too",
        to: "relative",
        folder: "Twin",
        typedElsewhere: { "Twin/Side/side.verse": lines("Twins<public> := module:", "    Second<public>:int = 1") },
        text: lines(`using { ${PROJECT}/Twin/Twins }`, "", "CaseX:int = First"),
        declined: [/'Twins' could also mean .*\/Twin\/Side\/Twins\./],
    },
    {
        name: "a file without errors after an edit",
        to: "absolute",
        folder: "Calm",
        before: lines("using { Levels }", "", "CaseY:int = LevelCount"),
        text: lines("using { Levels }", "", "CaseY:int = LevelCount + 1"),
        becomes: lines(`using { ${PROJECT}/Levels }`, "", "CaseY:int = LevelCount + 1"),
    },
    {
        name: "a folder whose name is an alias of a quoted path",
        to: "relative",
        folder: "Hut",
        text: lines(`Attic := import(${PROJECT}/Quoted/S'x y')`, `using { ${PROJECT}/Hut/Attic }`, "", "CaseV:int = AtticCount"),
        declined: [/'Attic' is also the name of a module alias/],
    },
    {
        name: "a folder whose name is an alias of the file",
        to: "relative",
        folder: "Den",
        text: lines("Lair := import(/Verse.org/Random)", `using { ${PROJECT}/Den/Lair }`, "", "CaseU:int = LairCount"),
        declined: [/'Lair' is also the name of a module alias/],
    },
    {
        name: "a folder whose name another folder has too, also where the compiler would take the name",
        to: "relative",
        text: lines(`using { ${PROJECT}/Shop }`, "", "CaseQ:int = RootShop"),
        declined: [/'Shop' could also mean .*\/Near\/Shop\./],
    },
    {
        name: "a quoted name in the file's own folder",
        to: "relative",
        folder: "Quoted",
        text: lines(`using { ${PROJECT}/Quoted/S'x y' }`, "", "CaseR:int = Spaced"),
        becomes: lines("using { S'x y' }", "", "CaseR:int = Spaced"),
    },
    {
        name: "a path of nothing",
        to: "relative",
        text: lines(`using { ${PROJECT}/NoSuchModule }`),
        declined: [/No module was found at .*\/NoSuchModule\./],
        errorCodes: [3587],
    },
    {
        name: "the project itself, which has no relative form",
        to: "relative",
        text: lines(`using { ${PROJECT} }`),
        declined: [/relative path/],
    },
    {
        name: "a module that just moved, by edits right after the opening of the two files",
        to: "absolute",
        folder: "Late",
        opened: ["Late/Old/old.verse", "Late/New/new.verse"],
        typedElsewhere: { "Late/Old/old.verse": lines("LateCount<public>:int = 1"), "Late/New/new.verse": lines("Crate<public> := module:", "    CrateCount<public>:int = 1") },
        text: lines(`using { ${PROJECT}/Late/Old }`, `using { ${PROJECT}/Late/New }`, "using { Crate }", "", "CaseLate:int = CrateCount"),
        becomes: lines(`using { ${PROJECT}/Late/Old }`, `using { ${PROJECT}/Late/New }`, `using { ${PROJECT}/Late/New/Crate }`, "", "CaseLate:int = CrateCount"),
    },
    {
        name: "a module that just moved, by a closed file deleted and one made in a folder that has others",
        to: "absolute",
        folder: "Disk",
        onDisk: { "Disk/Old/old.verse": null, "Disk/New/made.verse": lines("Barrel<public> := module:", "    BarrelCount<public>:int = 1") },
        text: lines(`using { ${PROJECT}/Disk/Old }`, `using { ${PROJECT}/Disk/New }`, "using { Barrel }", "", "CaseDisk:int = BarrelCount"),
        becomes: lines(`using { ${PROJECT}/Disk/Old }`, `using { ${PROJECT}/Disk/New }`, `using { ${PROJECT}/Disk/New/Barrel }`, "", "CaseDisk:int = BarrelCount"),
    },
    {
        name: "a module that just moved, by other text in two closed files, which the server does not read",
        to: "absolute",
        folder: "Git",
        onDisk: { "Git/Old/old.verse": lines("GitCount<public>:int = 1"), "Git/New/new.verse": lines("Basket<public> := module:", "    BasketCount<public>:int = 1") },
        text: lines(`using { ${PROJECT}/Git/Old }`, `using { ${PROJECT}/Git/New }`, "using { Basket }", "", "CaseGit:int = BasketCount"),
        offered: [`${PROJECT}/Git/Old/Basket`],
    },
    {
        name: "a folder, while the server has not read a closed file",
        to: "relative",
        text: lines(`using { ${PROJECT}/Levels }`, "", "CaseUnread:int = LevelCount"),
        declined: [/Verse files changed on disk/],
    },
    {
        name: "the module of the closed files, after UEFN wrote the project file again",
        to: "absolute",
        folder: "Git",
        rewritesProject: true,
        text: lines(`using { ${PROJECT}/Git/Old }`, `using { ${PROJECT}/Git/New }`, "using { Basket }", "", "CaseReloaded:int = BasketCount"),
        becomes: lines(`using { ${PROJECT}/Git/Old }`, `using { ${PROJECT}/Git/New }`, `using { ${PROJECT}/Git/New/Basket }`, "", "CaseReloaded:int = BasketCount"),
    },
];

const TESTS = CASES.map((testCase, i) => {
    const file = `${testCase.folder ? `${testCase.folder}/` : ""}case_${i}.verse`;
    return { ...testCase, file, typed: { ...testCase.typedElsewhere, ...(testCase.before && { [file]: testCase.text }) } };
});

/**
 * One project and one server for all cases, because the server takes longer to
 * start than to convert. An error of one file changes no answer in another one.
 */
let converted: Map<string, ConvertedFile>;
let errorsAfter: CompileError[];

beforeAll(async () => {
    const serverPath = findEpicServer();
    converted = await convertFiles(serverPath, { ...MODULES, ...Object.fromEntries(TESTS.map(({ file, before, text }) => [file, before ?? text])) }, TESTS);
    const sourcesAfter: Record<string, string | null> = {
        ...MODULES,
        ...Object.assign({}, ...TESTS.flatMap(({ typedElsewhere, onDisk }) => [typedElsewhere, onDisk])),
        ...Object.fromEntries([...converted].map(([file, { text }]) => [file, text])),
    };
    const isPresent = (entry: [string, string | null]): entry is [string, string] => entry[1] !== null;
    ({ errors: errorsAfter } = await compileVerse(serverPath, Object.fromEntries(Object.entries(sourcesAfter).filter(isPresent))));
});

test.each(TESTS)("to $to: $name", ({ file, text, becomes, declined = [], offered, errorCodes = [] }) => {
    const { text: after, report } = converted.get(file)!;

    expect(after).toBe(becomes ?? text);
    expect(report.declined.map(({ reason }) => reason)).toEqual(declined.map((reason) => expect.stringMatching(reason)));
    if (offered) {
        expect([...(report.conversions[0].possiblePaths ?? [])].sort()).toEqual([...offered].sort());
    }
    expect(errorsAfter.filter((error) => error.file === file).map(({ code }) => Number(code))).toEqual(errorCodes);
});

function lines(...text: string[]): string {
    return text.join("\n") + "\n";
}
