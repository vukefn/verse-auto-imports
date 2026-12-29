import * as path from "path";
import { contentPlace, definitionPath, definitionPathsIn, firstUnlexableSegment, isInProject, nameInPath, namesSameModule, pathSegments, referenceSegments, relativeReference } from "../importPaths";

const PROJECT = "/mygame@fortnite.com/mygame";

describe("path segments", () => {
    it("keeps a separator inside a quoted name (#442)", () => {
        expect(referenceSegments("Zone'1.5'.Shop")).toEqual([
            { text: "Zone'1.5'", offset: 0 },
            { text: "Shop", offset: 10 },
        ]);
        expect(pathSegments(`${PROJECT}/Zone'a/b'/Shop`)).toEqual(["mygame@fortnite.com", "mygame", "Zone'a/b'", "Shop"]);
    });

    it("leaves out the spaces around a dot", () => {
        expect(referenceSegments("HUD . Textures")).toEqual([
            { text: "HUD", offset: 0 },
            { text: "Textures", offset: 6 },
        ]);
    });

    it("names the last segment", () => {
        expect(nameInPath(`${PROJECT}/Shop`)).toBe("Shop");
        expect(nameInPath("/")).toBe("");
    });
});

describe("definition paths in the compiler's texts", () => {
    it.each([
        ["(/Verse.org:)SpatialMath", "/Verse.org/SpatialMath"],
        [`\`\`\`verse\n(${PROJECT}/Zone'(a)':)Shop'1.5'\n\`\`\``, `${PROJECT}/Zone'(a)'/Shop'1.5'`],
        ["Automatically imports missing modules", null],
        ["", null],
    ])("reads %j as %j", (hover, path) => {
        expect(definitionPath(hover)).toBe(path);
    });

    it("reads each path that a message names once", () => {
        expect(definitionPathsIn(`ambiguous: (${PROJECT}:)UI, (/Fortnite.com:)UI or (${PROJECT}:)UI`)).toEqual([`${PROJECT}/UI`, "/Fortnite.com/UI"]);
    });
});

describe("firstUnlexableSegment", () => {
    it.each([
        [`${PROJECT}/Shop`, null],
        [`${PROJECT}/Zone'2 b'/Shop`, null],
        [`${PROJECT}/My Mods/Shop`, "My Mods"],
        [`${PROJECT}/2Player/Shop`, "2Player"],
        ["/2player-game.com/Shop", null],
        ["/my game/Shop", "my game"],
    ])("finds in %s: %s", (path, segment) => {
        expect(firstUnlexableSegment(path)).toBe(segment);
    });
});

describe("project identity", () => {
    it("folds case in the project part only", () => {
        expect(namesSameModule("/MYGAME@Fortnite.com/MyGame/Shop", `${PROJECT}/Shop`, PROJECT)).toBe(true);
        expect(namesSameModule(`${PROJECT}/shop`, `${PROJECT}/Shop`, PROJECT)).toBe(false);
        expect(namesSameModule(`${PROJECT}/Shop/A`, `${PROJECT}/Shop`, PROJECT)).toBe(false);
    });

    it("ends the project part at a segment boundary", () => {
        expect(isInProject(`${PROJECT}/Shop`, PROJECT)).toBe(true);
        expect(isInProject(`${PROJECT}2/Shop`, PROJECT)).toBe(false);
        expect(isInProject("/mygame@fortnite.com", PROJECT)).toBe(false);
    });
});

describe("relativeReference", () => {
    it.each([
        ["in the file's own module", "Systems/Economy/Shop", "/Systems/Economy", "Shop"],
        ["beside the file's module", "Systems/Inventory", "/Systems/Economy", "Inventory"],
        ["on another branch", "UI/HUD/Textures", "/Systems/Economy", "UI.HUD.Textures"],
        ["behind a name that starts the same", "Economy/Shop", "/Econ", "Economy.Shop"],
        ["that differs from the scope only in case", "systems/Shop", "/Systems", "systems.Shop"],
        ["that is the file's own", "Systems/Economy", "/Systems/Economy", "Economy"],
        ["around the file's module", "Systems", "/Systems/Economy", "Systems"],
        ["from the project root", "Systems/Shop", "", "Systems.Shop"],
    ])("names a module %s", (_where, module, scope, reference) => {
        expect(relativeReference(`${PROJECT}/${module}`, PROJECT + scope, PROJECT)).toBe(reference);
    });

    it("has none for the project itself", () => {
        expect(relativeReference(PROJECT, `${PROJECT}/Systems`, PROJECT)).toBeNull();
    });
});

describe.each(["/work/Project", "/work/Plugins/ProjectCopy"])("contentPlace in the project %s", (project) => {
    const ROOT = path.resolve(project);

    it.each<[string, string, string | null, [string, string] | null]>([
        ["", "Content/a.verse", null, ["Content", ""]],
        ["", "Content/a.verse", "MyGame", ["Content", ""]],
        ["", "Content/Systems/Shop/a.verse", null, ["Content", "Systems/Shop"]],
        ["", "Content/Systems/Content/a.verse", null, ["Content", "Systems/Content"]],
        ["", "a.verse", null, null],
        ["", "Systems/Content/a.verse", null, null],
        ["", "Plugins/MyGame/Content/Systems/a.verse", "MyGame", ["Plugins/MyGame/Content", "Systems"]],
        ["", "Plugins/Other/Content/Systems/a.verse", "MyGame", null],
        ["", "Plugins/MyGame/Content/a.verse", null, null],
        ["", "../Elsewhere/Content/a.verse", null, null],
        ["../Elsewhere", "../Elsewhere/Content/a.verse", "MyGame", null],
        ["Content", "Content/Systems/a.verse", null, ["Content", "Systems"]],
        ["Content", "Content/Systems/a.verse", "MyGame", ["Content", "Systems"]],
        ["Plugins/MyGame/Content", "Plugins/MyGame/Content/Systems/a.verse", null, ["Plugins/MyGame/Content", "Systems"]],
        ["Plugins/MyGame/Content", "Plugins/MyGame/Content/Systems/a.verse", "MyGame", ["Plugins/MyGame/Content", "Systems"]],
        ["Plugins/Other/Content", "Plugins/Other/Content/Systems/a.verse", "MyGame", null],
        ["Plugins/MyGame/Plugins/Other/Content", "Plugins/MyGame/Plugins/Other/Content/a.verse", "MyGame", null],
        ["Plugins/MyGame", "Plugins/MyGame/Content/Systems/a.verse", "MyGame", ["Plugins/MyGame/Content", "Systems"]],
        ["Plugins/Other", "Plugins/Other/Content/Systems/a.verse", "MyGame", null],
    ])("in the workspace folder '%s', places %s with root plugin %s", (workspace, file, rootPlugin, expected) => {
        const place = contentPlace(path.join(ROOT, workspace), path.join(ROOT, file), ROOT, rootPlugin);

        expect(place).toEqual(expected && { contentFolder: path.join(ROOT, expected[0]), directory: expected[1] });
    });
});
