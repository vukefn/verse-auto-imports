import * as vscode from "vscode";
import { contentRootCandidates, findContentRoot, toContentRelativeDir } from "../contentRoot";

/**
 * The order decides which root wins in a project with more than one, and what is
 * left out is never scanned.
 */
describe("contentRootCandidates", () => {
    const WORKSPACE_ROOT = "C:/Project";

    it("offers the workspace folder itself when that is the Content folder", () => {
        // UEFN's generated workspace opens here, so this is the common case and
        // the one that must cost no filesystem check.
        expect(contentRootCandidates(`${WORKSPACE_ROOT}/Plugins/MyGame/Content`, "MyGame")).toEqual([""]);
    });

    it("offers the shallowest root first, so a Content below it stays a folder module", () => {
        expect(contentRootCandidates(WORKSPACE_ROOT, "MyGame")).toEqual(["Content", "Plugins/MyGame/Content"]);
    });

    // Only the root plugin's Content answers to bindings.projectVersePath, so a
    // project declaring none offers no evidence for a nested root.
    it("offers no nested root when the project declares no root plugin", () => {
        expect(contentRootCandidates(WORKSPACE_ROOT, null)).toEqual(["Content"]);
    });

    // Malformed project files. Such a name could put the root outside the workspace
    // folder.
    it.each(["../../Elsewhere", "..", ".", "Nested/Plugin", "Nested\\Plugin", "C:/Elsewhere"])("offers no nested root for the plugin name %p", (rootPluginName) => {
        expect(contentRootCandidates(WORKSPACE_ROOT, rootPluginName)).toEqual(["Content"]);
    });

    // The project file's own directory anchors Plugins/<root>/Content, so a
    // workspace opened above the project root - at Plugins - still reaches it.
    it("composes the nested root from the project file's directory", () => {
        expect(contentRootCandidates(`${WORKSPACE_ROOT}/Plugins`, "MyGame", WORKSPACE_ROOT)).toEqual(["Content", "MyGame/Content", "Plugins/MyGame/Content"]);
    });

    it("offers the composed root once when the project sits at the workspace folder", () => {
        expect(contentRootCandidates(WORKSPACE_ROOT, "MyGame", WORKSPACE_ROOT)).toEqual(["Content", "Plugins/MyGame/Content"]);
    });

    // The project file and its Content root are above the workspace folder, where
    // nothing may be written.
    it("drops a composed root that escapes the workspace folder", () => {
        expect(contentRootCandidates(`${WORKSPACE_ROOT}/Plugins/MyGame/Verse`, "MyGame", WORKSPACE_ROOT)).toEqual(["Content", "Plugins/MyGame/Content"]);
    });
});

/** A workspace opened at `<project>/Plugins` has its Content root one level below. */
describe("findContentRoot", () => {
    const statAcceptingDirectory = (fsPath: string) => async (uri: { fsPath: string }) => {
        if (uri.fsPath.replace(/\\/g, "/") === fsPath) {
            return { type: vscode.FileType.Directory };
        }
        throw new Error("ENOENT");
    };

    afterEach(() => {
        (vscode.workspace.fs.stat as jest.Mock).mockReset().mockRejectedValue(new Error("ENOENT"));
    });

    it("finds the root plugin's Content from a workspace opened at Plugins", async () => {
        (vscode.workspace.fs.stat as jest.Mock).mockImplementation(statAcceptingDirectory("C:/Project/Plugins/MyGame/Content"));

        const root = await findContentRoot({ uri: vscode.Uri.file("C:/Project/Plugins") }, "MyGame", "C:/Project");

        expect(root?.fsPath.replace(/\\/g, "/")).toBe("C:/Project/Plugins/MyGame/Content");
    });

    it("still answers null when the composed root does not exist on disk", async () => {
        const root = await findContentRoot({ uri: vscode.Uri.file("C:/Project/Plugins") }, "MyGame", "C:/Project");

        expect(root).toBeNull();
    });
});

// The other candidates are found by a stat, which ignores case on Windows, so this
// one must too.
describe("contentRootCandidates under the platform's case rule", () => {
    const realPlatform = process.platform;
    const setPlatform = (platform: string): void => {
        Object.defineProperty(process, "platform", { value: platform, configurable: true });
    };

    afterEach(() => setPlatform(realPlatform));

    it("offers the folder itself for an on-disk `content`, where the filesystem folds case", () => {
        setPlatform("win32");

        expect(contentRootCandidates("C:/Project/content", null)).toEqual([""]);
    });

    it("keeps the spellings apart where the filesystem is byte-exact", () => {
        setPlatform("linux");

        expect(contentRootCandidates("/repo/content", null)).toEqual(["Content"]);
    });
});

describe("toContentRelativeDir", () => {
    const CONTENT_ROOT = "/project/Plugins/MyGame/Content";

    it("gives the directory below the root, and an empty string at the root", () => {
        expect(toContentRelativeDir(`${CONTENT_ROOT}/Systems/Combat/main.verse`, CONTENT_ROOT)).toBe("Systems/Combat");
        expect(toContentRelativeDir(`${CONTENT_ROOT}/main.verse`, CONTENT_ROOT)).toBe("");
    });

    it("places no file outside the root", () => {
        expect(toContentRelativeDir("/project/Plugins/Other/Content/main.verse", CONTENT_ROOT)).toBeNull();
    });

    // The names only share a prefix, which a string comparison would accept.
    it("places no file of a sibling directory whose name starts the same", () => {
        expect(toContentRelativeDir(`${CONTENT_ROOT}Extra/main.verse`, CONTENT_ROOT)).toBeNull();
    });
});
