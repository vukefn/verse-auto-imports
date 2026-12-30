import { findEpicServer } from "./epicServer";
import { addOfferedImport, autoImport, offeredImports } from "./extensionEdits";
import { compileVerse } from "./verseCompiler";
import { PROJECT_VERSE_PATH, VerseSources } from "./verseProject";

/** An unknown member that two modules define. */
interface MemberCase {
    name: string;
    main: string;
    otherFiles?: VerseSources;
    /** The modules that define the member, the one that the compiler names first. */
    owners: string[];
    /** The owners whose import makes the project compile. */
    correct: string[];
}

const GET_GOLD = lines("using { /Verse.org/Simulation }", "(A:agent).GetGold<public>():int = 1");

const CASES: MemberCase[] = [
    {
        name: "extension method of two SpatialMath modules",
        main: lines("using { /Fortnite.com/Devices }", "using { /Verse.org/Simulation }", "", "Read(Prop:creative_prop):void =", "    Angles := Prop.GetTransform().Rotation.GetYawPitchRollDegrees()"),
        owners: ["/Verse.org/SpatialMath", "/UnrealEngine.com/Temporary/SpatialMath"],
        correct: ["/UnrealEngine.com/Temporary/SpatialMath"],
    },
    {
        name: "extension method of two project folders",
        main: lines("using { /Verse.org/Simulation }", "", "Read(A:agent):int = A.GetGold()"),
        otherFiles: { "Econ/gold.verse": GET_GOLD, "Shop/gold.verse": GET_GOLD },
        owners: [`${PROJECT_VERSE_PATH}/Econ`, `${PROJECT_VERSE_PATH}/Shop`],
        correct: [`${PROJECT_VERSE_PATH}/Econ`, `${PROJECT_VERSE_PATH}/Shop`],
    },
];

const server = findEpicServer();
const editedFile = "main.verse";

test.concurrent.each(CASES)("$name: the user picks the module", async ({ main, otherFiles, owners, correct }) => {
    const compile = (text: string) => compileVerse(server, { ...otherFiles, [editedFile]: text });
    const before = await compile(main);
    expect(before.errors.map(({ message }) => /using \{ (\S+) \}/.exec(message)?.[1])).toEqual([owners[0]]);

    const project = { ...before, editedFile, files: [...Object.keys(otherFiles ?? {}), editedFile] };
    expect(await autoImport(main, project)).toBe(main);
    expect(await offeredImports(main, project)).toEqual(owners.map((owner) => `using { ${owner} }`));

    const results = await Promise.all(correct.map(async (owner) => compile(await addOfferedImport(`using { ${owner} }`)(main, project))));
    expect(results.map(({ errors }) => errors)).toEqual(correct.map(() => []));
});

function lines(...text: string[]): string {
    return text.join("\n") + "\n";
}
