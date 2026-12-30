import * as vscode from "vscode";
import { dropReplacedSettings, readSetting, settingsFor, writeSetting, writeTargetFor } from "../settings";

const getConfiguration = vscode.workspace.getConfiguration as unknown as jest.Mock;

/** The levels inspect() reports as carrying an explicit value. */
interface Levels {
    workspaceFolderValue?: unknown;
    workspaceValue?: unknown;
    globalValue?: unknown;
}

/**
 * A configuration whose inspect() reports exactly `levels`. Pass undefined for
 * the answer VS Code gives an unregistered key or a non-leaf section.
 */
function stubConfiguration(levels: Levels | undefined = {}): vscode.WorkspaceConfiguration {
    const config = {
        get: jest.fn().mockImplementation((_key: string, defaultValue?: unknown) => defaultValue),
        update: jest.fn().mockResolvedValue(undefined),
        inspect: jest.fn().mockReturnValue(levels === undefined ? undefined : { key: "verseAutoImports.behavior.importSyntax", ...levels }),
    };
    getConfiguration.mockReturnValue(config);
    return config as unknown as vscode.WorkspaceConfiguration;
}

afterEach(() => {
    getConfiguration.mockClear();
});

describe("settingsFor", () => {
    it("passes the resource through, so a folder value can resolve", () => {
        stubConfiguration();
        const uri = vscode.Uri.file("C:\\Project\\Content\\device.verse");

        settingsFor(uri);

        expect(getConfiguration).toHaveBeenCalledWith("verseAutoImports", uri);
    });

    it("asks for the window's configuration when the caller holds no resource", () => {
        stubConfiguration();

        settingsFor();

        expect(getConfiguration).toHaveBeenCalledWith("verseAutoImports", undefined);
    });
});

describe("writeTargetFor", () => {
    it("writes to the workspace folder when one already overrides the setting", () => {
        const config = stubConfiguration({ workspaceFolderValue: "dot", globalValue: "curly" });

        expect(writeTargetFor(config, "behavior.importSyntax", true)).toBe(vscode.ConfigurationTarget.WorkspaceFolder);
    });

    it("never picks the workspace folder for an unscoped configuration, which update rejects", () => {
        const config = stubConfiguration({ workspaceFolderValue: "dot" });

        expect(writeTargetFor(config, "behavior.importSyntax", false)).toBe(vscode.ConfigurationTarget.Global);
    });

    // In a single-root workspace inspect() reports a folder value for a
    // window-scoped setting too, and update() rejects a write to it.
    it("never picks the workspace folder for a window-scoped setting, which update also rejects", () => {
        const config = stubConfiguration({ workspaceFolderValue: true, workspaceValue: true });

        expect(writeTargetFor(config, "general.autoImportScope", true)).toBe(vscode.ConfigurationTarget.Workspace);
    });

    it("falls back to user settings when a window-scoped setting has only a folder value", () => {
        const config = stubConfiguration({ workspaceFolderValue: true });

        expect(writeTargetFor(config, "pathConversion.inlayHintVisibility", true)).toBe(vscode.ConfigurationTarget.Global);
    });

    it("writes to the workspace when it holds the override, not over it", () => {
        const config = stubConfiguration({ workspaceValue: "dot", globalValue: "curly" });

        expect(writeTargetFor(config, "behavior.importSyntax", true)).toBe(vscode.ConfigurationTarget.Workspace);
    });

    it("prefers the folder over the workspace, matching how the two resolve", () => {
        const config = stubConfiguration({ workspaceFolderValue: "dot", workspaceValue: "curly" });

        expect(writeTargetFor(config, "behavior.importSyntax", true)).toBe(vscode.ConfigurationTarget.WorkspaceFolder);
    });

    it("writes to user settings when only they override the setting", () => {
        const config = stubConfiguration({ globalValue: "dot" });

        expect(writeTargetFor(config, "behavior.importSyntax", true)).toBe(vscode.ConfigurationTarget.Global);
    });

    it("writes to user settings when nothing overrides the setting", () => {
        const config = stubConfiguration({});

        expect(writeTargetFor(config, "behavior.importSyntax", true)).toBe(vscode.ConfigurationTarget.Global);
    });

    it("writes to user settings when inspect answers nothing at all", () => {
        const config = stubConfiguration(undefined);

        expect(writeTargetFor(config, "behavior.importSyntax", true)).toBe(vscode.ConfigurationTarget.Global);
    });

    // A false workspaceValue is an override like any other.
    it("treats an explicit false as an override", () => {
        const config = stubConfiguration({ workspaceValue: false });

        expect(writeTargetFor(config, "general.autoImportScope", true)).toBe(vscode.ConfigurationTarget.Workspace);
    });
});

describe("a renamed setting", () => {
    /** A configuration with the given levels for each key. */
    function stubKeys(levels: Record<string, Levels>): vscode.WorkspaceConfiguration {
        const config = stubConfiguration();
        (config.inspect as jest.Mock).mockImplementation((key: string) => ({ key, ...levels[key] }));
        (config.get as jest.Mock).mockImplementation((key: string, fallback?: unknown) => {
            const own = levels[key];
            return own?.workspaceFolderValue ?? own?.workspaceValue ?? own?.globalValue ?? fallback;
        });
        return config;
    }

    const OLD = "pathConversion.enableCodeLens";
    const NEW = "pathConversion.enableInlayHints";

    it("still counts under its former name", () => {
        stubKeys({ [OLD]: { globalValue: false } });

        expect(readSetting(NEW, true)).toBe(false);
    });

    it("counts under its present name on the same level", () => {
        stubKeys({ [OLD]: { globalValue: false }, [NEW]: { globalValue: true } });

        expect(readSetting(NEW, true)).toBe(true);
    });

    it("counts on the more specific level, also under the former name", () => {
        stubKeys({ [OLD]: { workspaceValue: false }, [NEW]: { globalValue: true } });

        expect(readSetting(NEW, true)).toBe(false);
    });

    it("has the fallback without any value", () => {
        stubKeys({});

        expect(readSetting(NEW, true)).toBe(true);
    });

    it.each([
        ["hover", "currentLine"],
        ["always", "always"],
    ])("turns the former visibility %s into %s", (former, present) => {
        stubKeys({ "pathConversion.codeLensVisibility": { globalValue: former } });

        expect(readSetting("pathConversion.inlayHintVisibility", "currentLine")).toBe(present);
    });

    it("is written to the level that its former name overrides", async () => {
        const config = stubKeys({ [OLD]: { workspaceValue: false } });

        await writeSetting(NEW, true);

        expect(config.update).toHaveBeenCalledWith(NEW, true, vscode.ConfigurationTarget.Workspace);
    });

    it("loses its former value on the level that has a present one, and only there", async () => {
        const config = stubKeys({ [OLD]: { globalValue: false, workspaceValue: false }, [NEW]: { globalValue: false } });

        await dropReplacedSettings();

        expect((config.update as jest.Mock).mock.calls).toEqual([[OLD, undefined, vscode.ConfigurationTarget.Global]]);
    });

    it("loses its former value in a workspace folder only when a folder can hold the setting", async () => {
        const folder = { workspaceFolderValue: "always" };
        const config = stubKeys({ [OLD]: folder, [NEW]: folder, "pathConversion.codeLensVisibility": folder, "pathConversion.inlayHintVisibility": folder });
        const workspace = vscode.workspace as { workspaceFolders: unknown };
        workspace.workspaceFolders = [{ uri: vscode.Uri.file("C:\\Project"), name: "Project", index: 0 }];

        await dropReplacedSettings().finally(() => (workspace.workspaceFolders = undefined));

        expect((config.update as jest.Mock).mock.calls).toEqual([[OLD, undefined, vscode.ConfigurationTarget.WorkspaceFolder]]);
    });
});

describe("writeSetting", () => {
    it("writes at the level the override already lives on", async () => {
        const config = stubConfiguration({ workspaceValue: false });

        await writeSetting("general.autoImport", true);

        expect(config.update).toHaveBeenCalledWith("general.autoImport", true, vscode.ConfigurationTarget.Workspace);
    });

    it("scopes the configuration it writes through to the resource it was given", async () => {
        stubConfiguration({});
        const uri = vscode.Uri.file("C:\\Project\\Content\\device.verse");

        await writeSetting("general.autoImport", false, uri);

        expect(getConfiguration).toHaveBeenCalledWith("verseAutoImports", uri);
    });
});
