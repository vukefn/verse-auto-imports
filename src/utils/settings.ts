import * as vscode from "vscode";
import { logger } from "./logger";

/** The configuration section every setting this extension contributes lives under. */
const SECTION = "verseAutoImports";

/**
 * The settings that package.json declares with `"scope": "resource"`, the only ones
 * a workspace folder may hold. A test keeps the two the same.
 *
 * A `workspaceFolderValue` does not show this: in a single-root workspace inspect()
 * reports one for window-scoped settings too, and update() rejects those.
 */
export const RESOURCE_SCOPED: ReadonlySet<string> = new Set([
    "behavior.ambiguousImports",
    "behavior.emptyLinesAfterImports",
    "behavior.importGrouping",
    "behavior.importSyntax",
    "behavior.preserveImportLocations",
    "behavior.sortImportsAlphabetically",
    "general.autoImport",
    "moduleVisibility.definitionsFileName",
    "pathConversion.enableCodeLens",
    "pathConversion.enableInlayHints",
]);

/** The levels a user can set a setting at, the one that wins first. */
const LEVELS = ["workspaceFolderValue", "workspaceValue", "globalValue"] as const;

/** The levels that a configuration without a resource can write, and the one that needs a folder. */
const WINDOW_LEVELS = [
    ["globalValue", vscode.ConfigurationTarget.Global],
    ["workspaceValue", vscode.ConfigurationTarget.Workspace],
] as const;
const FOLDER_LEVELS = [["workspaceFolderValue", vscode.ConfigurationTarget.WorkspaceFolder]] as const;

/** An earlier name of a setting, whose value still counts. */
interface FormerSetting {
    key: string;
    toCurrent?: (value: unknown) => unknown;
}

/** The renamed settings by their present key. The manifest keeps each former key as a deprecated one. */
const FORMER_SETTINGS: ReadonlyMap<string, FormerSetting> = new Map<string, FormerSetting>([
    ["pathConversion.enableInlayHints", { key: "pathConversion.enableCodeLens" }],
    ["pathConversion.inlayHintVisibility", { key: "pathConversion.codeLensVisibility", toCurrent: (value) => (value === "hover" ? "currentLine" : value) }],
]);

/** The file the user is looking at, which command surfaces resolve settings against. */
export function activeResource(): vscode.Uri | undefined {
    return vscode.window.activeTextEditor?.document.uri;
}

/**
 * The extension's configuration, resolved for `resource`. Without one a
 * resource-scoped setting answers for the window, and a folder override is ignored
 * in silence.
 *
 * @param resource A `Uri` and never a `TextDocument`, which would also switch on
 * `[verse]` language blocks.
 */
export function settingsFor(resource?: vscode.Uri): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration(SECTION, resource);
}

/**
 * The value of a setting, also when the user set it under its former name. A more
 * specific level wins under either name; on one level the present name does.
 */
export function readSetting<T>(key: string, fallback: T, resource?: vscode.Uri): T;
export function readSetting<T>(key: string, fallback?: T, resource?: vscode.Uri): T | undefined;
export function readSetting<T>(key: string, fallback?: T, resource?: vscode.Uri): T | undefined {
    const config = settingsFor(resource);
    const former = FORMER_SETTINGS.get(key);
    if (former) {
        const present = config.inspect(key);
        const past = config.inspect(former.key);
        const level = LEVELS.find((candidate) => present?.[candidate] !== undefined || past?.[candidate] !== undefined);
        if (level && present?.[level] === undefined) {
            const value = past?.[level];
            return (former.toCurrent ? former.toCurrent(value) : value) as T;
        }
    }
    return fallback === undefined ? config.get<T>(key) : config.get<T>(key, fallback);
}

/**
 * The most specific level that already overrides the setting, under its present or
 * its former name, because a value written below it has no effect.
 *
 * Both conditions on WorkspaceFolder prevent an error of `update`, which rejects
 * that level for a window-scoped setting and for a configuration without a
 * resource.
 *
 * @param scopedToResource Whether `config` was obtained with a resource.
 */
export function writeTargetFor(config: vscode.WorkspaceConfiguration, key: string, scopedToResource: boolean): vscode.ConfigurationTarget {
    const former = FORMER_SETTINGS.get(key);
    // inspect() answers nothing for an unregistered key.
    const infos = [config.inspect(key), former && config.inspect(former.key)];
    const isSetAt = (level: (typeof LEVELS)[number]) => infos.some((info) => info?.[level] !== undefined);
    if (scopedToResource && RESOURCE_SCOPED.has(key) && isSetAt("workspaceFolderValue")) {
        return vscode.ConfigurationTarget.WorkspaceFolder;
    }
    if (isSetAt("workspaceValue")) {
        return vscode.ConfigurationTarget.Workspace;
    }
    return vscode.ConfigurationTarget.Global;
}

/**
 * Removes the value under a former name on each level that has one under the
 * present name.
 *
 * The Settings editor removes a value that is set back to its default. A former
 * value that is still there would then count again, against what the user chose.
 */
export async function dropReplacedSettings(): Promise<void> {
    const scopes = [undefined, ...(vscode.workspace.workspaceFolders ?? []).map(({ uri }) => uri)];
    for (const [key, former] of FORMER_SETTINGS) {
        for (const scope of scopes) {
            const config = settingsFor(scope);
            const present = config.inspect(key);
            const past = config.inspect(former.key);
            const levels = scope === undefined ? WINDOW_LEVELS : RESOURCE_SCOPED.has(former.key) ? FOLDER_LEVELS : [];
            for (const [level, target] of levels) {
                if (present?.[level] === undefined || past?.[level] === undefined) continue;
                try {
                    await config.update(former.key, undefined, target);
                } catch (error) {
                    logger.debug("Settings", `Could not remove ${former.key}: ${error}`);
                }
            }
        }
    }
}

/** Keeps `dropReplacedSettings` applied: now, and at each change of a renamed setting. */
export function watchReplacedSettings(): vscode.Disposable {
    void dropReplacedSettings();
    return vscode.workspace.onDidChangeConfiguration((event) => {
        if ([...FORMER_SETTINGS.keys()].some((key) => event.affectsConfiguration(`${SECTION}.${key}`))) void dropReplacedSettings();
    });
}

/** Writes a setting to the level that already overrides it, or else to the user settings. */
export async function writeSetting(key: string, value: unknown, resource?: vscode.Uri): Promise<void> {
    const config = settingsFor(resource);
    await config.update(key, value, writeTargetFor(config, key, resource !== undefined));
}
