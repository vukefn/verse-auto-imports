import * as fs from "fs";
import { ConversionCase, lines, testConversions } from "./conversionCases";
import { LiveProject } from "./liveConversion";
import { PROJECT_VERSE_PATH, VerseSources } from "./verseProject";

const PROJECT = PROJECT_VERSE_PATH;

/** Each case works in a folder of its own, where the module `<folder>Shelf` moves from `<folder>Old` to `<folder>New` or gets a namesake there. */
const FOLDERS = ["Start", "Opened", "Series", "Lookup", "Moved", "Swapped", "Restored", "Held", "Typed", "Added", "Rewritten", "Gone", "Second", "Assets", "Near", "Kind"];

const shelfOf = (folder: string) => lines(`${folder}Shelf<public> := module:`, `    ${folder}Count<public>:int = 1`);
const other = (folder: string, name: string) => lines(`${folder}${name}Count<public>:int = 1`);
const oldFile = (folder: string) => `${folder}/${folder}Old/old.verse`;
const newFile = (folder: string) => `${folder}/${folder}New/new.verse`;

const MODULES: VerseSources = Object.assign(
    {
        "Renamed/Before/before.verse": lines("RenamedCount<public>:int = 1"),
        "Left/Behind/behind.verse": lines("LeftCount<public>:int = 1"),
        "Aliased/Target/target.verse": lines("AliasedCount<public>:int = 1"),
        "Aliased/alias.verse": lines(`TargetAlias<public> := import(${PROJECT}/Aliased/Target)`),
    },
    ...FOLDERS.map((folder) => ({ [oldFile(folder)]: shelfOf(folder), [newFile(folder)]: other(folder, "New"), [`${folder}/${folder}Old/rest.verse`]: other(folder, "Rest") })),
);

const assetsDigest = (...declarations: string[]) => lines(`# Verse path: ${PROJECT}`, ...declarations);

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function moveInEditor(live: LiveProject, folder: string): Promise<void> {
    await live.type(oldFile(folder), other(folder, "Old"));
    await live.type(newFile(folder), shelfOf(folder));
}

const importsOf = (folder: string, shelf: string) =>
    lines(`using { ${PROJECT}/${folder}/${folder}Old }`, `using { ${PROJECT}/${folder}/${folder}New }`, `using { ${shelf} }`, "", `Case${folder}:int = ${folder}Count`);
const absolute = (folder: string, name: string) => `${PROJECT}/${folder}/${folder}${name}/${folder}Shelf`;

/** The conversion of an import of a module that moved, which must give the new path, with or without a question. */
const moved = (folder: string, name: string, change: ConversionCase["change"], moment?: ConversionCase["moment"]): ConversionCase => ({
    name: `a module that moved by ${name}`,
    to: "absolute",
    folder,
    moment,
    change,
    confirms: true,
    canAsk: true,
    text: importsOf(folder, `${folder}Shelf`),
    becomes: importsOf(folder, absolute(folder, "New")),
});

/** The conversion of an import whose name got a second module, which the user has to pick from. */
const doubled = (folder: string, name: string, change: ConversionCase["change"]): ConversionCase => ({
    name: `a name that means a second module by ${name}`,
    to: "absolute",
    folder,
    change,
    text: importsOf(folder, `${folder}Shelf`),
    offered: [absolute(folder, "Old"), absolute(folder, "New")],
    errorCodes: [3588, 3506],
});

const CASES: ConversionCase[] = [
    moved("Start", "edits during the compile of the start", (live) => moveInEditor(live, "Start"), "start"),
    moved(
        "Restored",
        "unsaved text that VS Code restores at the start",
        async (live) => {
            await live.open(oldFile("Restored"), other("Restored", "Old"));
            await live.open(newFile("Restored"), shelfOf("Restored"));
        },
        "start",
    ),
    moved("Opened", "edits during the compile of the opened files", async (live) => {
        await live.open(oldFile("Opened"));
        await live.open(newFile("Opened"));
        await pause(100);
        await moveInEditor(live, "Opened");
    }),
    moved("Series", "edits of two files that opened shortly after each other", async (live) => {
        await live.open(oldFile("Series"));
        await pause(300);
        await live.open(newFile("Series"));
        await pause(1_000);
        await moveInEditor(live, "Series");
    }),
    moved("Lookup", "edits during the lookup", (live) => moveInEditor(live, "Lookup"), "lookup"),
    moved("Moved", "a closed file that was deleted and one that was made", async (live) => {
        await live.remove(oldFile("Moved"));
        await live.write("Moved/MovedNew/made.verse", shelfOf("Moved"));
    }),
    moved("Swapped", "another text in two closed files", async (live) => {
        await live.write(oldFile("Swapped"), other("Swapped", "Old"));
        await live.write(newFile("Swapped"), shelfOf("Swapped"));
    }),
    moved("Held", "a change on the disk that the server has no event of, while another file opens", async (live) => {
        await live.remove(oldFile("Held"), true);
        await live.write("Held/HeldNew/made.verse", shelfOf("Held"), true);
        await live.open("Held/HeldOld/rest.verse");
    }),
    doubled("Typed", "an edit", (live) => live.type(newFile("Typed"), shelfOf("Typed"))),
    doubled("Added", "a closed file that was made", (live) => live.write("Added/AddedNew/made.verse", shelfOf("Added"))),
    doubled("Rewritten", "another text in a closed file", (live) => live.write(newFile("Rewritten"), shelfOf("Rewritten"))),
    {
        name: "a name that means a second module by the assets that UEFN generated",
        to: "absolute",
        folder: "Assets",
        change: async ({ project }) =>
            fs.writeFileSync(
                project.assetsDigestFile,
                assetsDigest("Assets := module:", "    AssetsNew := module:", "        AssetsShelf<public> := module:", "            Skin<public>:int = external {}"),
            ),
        text: importsOf("Assets", "AssetsShelf"),
        offered: [absolute("Assets", "Old"), absolute("Assets", "New")],
        errorCodes: [3588, 3506],
    },
    {
        name: "a folder that was renamed, whose old path the user has to confirm",
        to: "absolute",
        folder: "Renamed",
        change: async (live) => live.renameFolder("Renamed/Before", "Renamed/After"),
        text: lines("using { Before }"),
        offered: [`${PROJECT}/Renamed/Before`],
        errorCodes: [3506],
    },
    {
        name: "an alias of a folder that was renamed, whose old path the user has to confirm",
        to: "absolute",
        folder: "Aliased",
        change: async (live) => live.renameFolder("Aliased/Target", "Aliased/Renamed"),
        text: lines("using { TargetAlias }"),
        offered: [`${PROJECT}/Aliased/Target`],
    },
    {
        name: "a folder that was renamed",
        to: "relative",
        folder: "Left",
        change: async (live) => live.renameFolder("Left/Behind", "Left/Ahead"),
        text: lines(`using { ${PROJECT}/Left/Behind }`),
        declined: [/No module was found at .*\/Left\/Behind\./],
        errorCodes: [3587],
    },
    {
        name: "a module whose closed file was deleted",
        to: "relative",
        folder: "Gone",
        change: (live) => live.remove(oldFile("Gone"), true),
        text: lines(`using { ${absolute("Gone", "Old")} }`),
        declined: [/No module was found at .*\/Gone\/GoneOld\/GoneShelf\./],
        errorCodes: [3587],
    },
    {
        name: "a module that got a namesake in a closed file",
        to: "relative",
        folder: "Second",
        change: (live) => live.write(newFile("Second"), lines("SecondOld<public> := module:", "    SecondCount<public>:int = 1")),
        text: lines(`using { ${PROJECT}/Second/SecondNew }`, `using { ${PROJECT}/Second/SecondOld }`),
        becomes: lines("using { SecondNew }", `using { ${PROJECT}/Second/SecondOld }`),
        declined: [/'SecondOld' could also mean .*\/Second\/SecondNew\/SecondOld\./],
    },
    {
        name: "a module that got a class as a namesake inside an imported module",
        to: "relative",
        folder: "Kind",
        change: (live) => live.type(newFile("Kind"), lines("KindHolder<public> := module:", "    KindOld<public> := class {}")),
        text: lines(`using { ${PROJECT}/Kind/KindNew/KindHolder }`, `using { ${PROJECT}/Kind/KindOld }`),
        becomes: lines("using { KindNew.KindHolder }", `using { ${PROJECT}/Kind/KindOld }`),
        declined: [/'KindOld' could also mean .*\/Kind\/KindNew\/KindHolder\/KindOld\./],
    },
    {
        name: "a folder that got a namesake in a new folder",
        to: "relative",
        folder: "Near/NearOld",
        change: (live) => live.write("Near/NearOld/NearNew/made.verse", ""),
        text: lines(`using { ${PROJECT}/Near/NearNew }`, "", "CaseNear:int = NearNewCount"),
        declined: [/'NearNew' could also mean .*\/Near\/NearOld\/NearNew\./],
    },
];

testConversions(MODULES, CASES, assetsDigest());
