import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { pathToFileURL } from "url";

/** The folder with Epic's built-in digests that every test project compiles against. */
const DIGEST_FOLDER = path.join(__dirname, "..", "..", "test-fixtures", "digests");

const DIGEST_NAMES = ["Fortnite", "Verse", "UnrealEngine"] as const;

/** The Verse path of the test project, which its `Content` folder answers to. */
export const PROJECT_VERSE_PATH = "/vukefn@fortnite.com/CompileTest";

export const PROJECT_NAME = "CompileTest";

/** The packages each built-in digest compiles against. */
const DIGEST_DEPENDENCIES: Record<(typeof DIGEST_NAMES)[number], string[]> = {
    Verse: [],
    UnrealEngine: ["Verse"],
    Fortnite: ["UnrealEngine", "Verse"],
};

/** Verse sources by their path relative to the project's `Content` folder. */
export type VerseSources = Readonly<Record<string, string>>;

/** A Verse project on disk, laid out as UEFN writes one. */
export interface VerseProject {
    /** The folder of the `.uefnproject` file. It is in a folder called Plugins and has another name than the root plugin, which is the hardest place for a project to be told from a plugin. */
    projectDirectory: string;
    contentFolder: string;
    /** What UEFN generates for the project's assets. */
    assetsDigestFile: string;
    /** The folders UEFN lists in the workspace file it opens VS Code with. */
    workspaceFolders: { name: string; uri: string }[];
}

/**
 * Writes a project with `sources` to a temp folder, and removes it after `use`.
 *
 * @param assetsDigest What UEFN generates for the project's assets.
 */
export async function withVerseProject<T>(sources: VerseSources, assetsDigest: string, use: (project: VerseProject) => Promise<T>): Promise<T> {
    // Resolved, because the temp folder can be a short (8.3) name on Windows,
    // and the server publishes diagnostics under the long one.
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "verse-compile-test-")));
    try {
        return await use(writeProject(root, sources, assetsDigest));
    } finally {
        // Retried: Windows keeps the server's handles for a moment after it ends.
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
}

function writeProject(root: string, sources: VerseSources, assetsDigest: string): VerseProject {
    const projectDirectory = path.join(root, "Plugins", `${PROJECT_NAME}Copy`);
    const contentFolder = path.join(projectDirectory, "Content");
    const assetsFolder = path.join(root, "Digests", `${PROJECT_NAME}-Assets`);
    const digestFolder = path.join(root, "Digests", "BuiltIn");
    const projectFolder = path.join(root, "vproject");
    [contentFolder, assetsFolder, projectFolder].forEach((folder) => fs.mkdirSync(folder, { recursive: true }));

    for (const [relativePath, text] of Object.entries(sources)) {
        const file = path.join(contentFolder, relativePath);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
    }

    const assetsDigestFile = path.join(assetsFolder, `${PROJECT_NAME}-Assets.digest.verse`);
    fs.writeFileSync(assetsDigestFile, assetsDigest);

    // A package is a folder, and a file found twice declares everything twice,
    // so each digest gets a folder of its own.
    for (const name of DIGEST_NAMES) {
        fs.mkdirSync(path.join(digestFolder, name), { recursive: true });
        const file = `${name}.digest.verse`;
        fs.copyFileSync(path.join(DIGEST_FOLDER, file), path.join(digestFolder, name, file));
    }

    const assetsPackage = `${PROJECT_NAME}/Assets`;
    const packages = [
        versePackage(PROJECT_NAME, contentFolder, PROJECT_VERSE_PATH, "PublicUser", [assetsPackage, ...DIGEST_NAMES], { role: "Source", verseVersion: 1 }),
        versePackage(assetsPackage, assetsFolder, PROJECT_VERSE_PATH, "InternalUser", [...DIGEST_NAMES], { verseVersion: 1, treatModulesAsImplicit: true }),
        ...DIGEST_NAMES.map((name) => versePackage(name, path.join(digestFolder, name), `/${name}.${name === "Verse" ? "org" : "com"}`, "PublicAPI", DIGEST_DEPENDENCIES[name], { vniDestDir: name })),
    ];
    fs.writeFileSync(path.join(projectFolder, `${PROJECT_NAME}.vproject`), JSON.stringify({ packages, maxNumPersistentVars: 6 }, null, 4));

    return {
        projectDirectory,
        contentFolder,
        assetsDigestFile,
        workspaceFolders: [
            { name: `${PROJECT_VERSE_PATH} (${PROJECT_NAME})`, folder: contentFolder },
            { name: `${PROJECT_VERSE_PATH} (${assetsPackage})`, folder: assetsFolder },
            { name: "vproject (read-only)", folder: projectFolder },
            { name: "Built-in Digests", folder: digestFolder },
        ].map(({ name, folder }) => ({ name, uri: pathToFileURL(folder).href })),
    };
}

/** One package of a `.vproject`: an external, read-only one unless `settings` says "Source". */
function versePackage(name: string, folder: string, versePath: string, verseScope: string, dependencyPackages: string[], settings: Record<string, unknown>): object {
    return {
        desc: {
            name,
            publicName: "",
            dirPath: folder.replace(/\\/g, "/"),
            settings: {
                versePath,
                verseScope,
                role: "External",
                dependencyPackages,
                allowExperimental: false,
                enableAssetRedirectorReflection: false,
                defaultAssetAccessSpecifier: "Private",
                additionalScopedAccessPaths: [],
                enableVNI: true,
                ...settings,
            },
        },
        readOnly: settings.role !== "Source",
    };
}
