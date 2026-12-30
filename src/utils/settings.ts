import * as vscode from "vscode";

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
    "behavior.emptyLinesAfterImports",
    "behavior.importGrouping",
    "behavior.importSyntax",
    "behavior.multiOptionStrategy",
    "behavior.preserveImportLocations",
    "behavior.sortImportsAlphabetically",
    "general.autoImport",
    "moduleVisibility.definitionsFileName",
    "pathConversion.enableCodeLens",
    "quickFix.showDescriptions",
    "quickFix.sortAlphabetically",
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
 * The most specific level that already overrides the setting, because a value
 * written below it has no effect.
 *
 * Both conditions on WorkspaceFolder prevent an error of `update`, which rejects
 * that level for a window-scoped setting and for a configuration without a
 * resource.
 *
 * @param scopedToResource Whether `config` was obtained with a resource.
 */
export function writeTargetFor(config: vscode.WorkspaceConfiguration, key: string, scopedToResource: boolean): vscode.ConfigurationTarget {
    // Absent for an unregistered key.
    const info = config.inspect(key);
    if (scopedToResource && RESOURCE_SCOPED.has(key) && info?.workspaceFolderValue !== undefined) {
        return vscode.ConfigurationTarget.WorkspaceFolder;
    }
    if (info?.workspaceValue !== undefined) {
        return vscode.ConfigurationTarget.Workspace;
    }
    return vscode.ConfigurationTarget.Global;
}

/** Writes a setting to the level that already overrides it, or else to the user settings. */
export async function writeSetting(key: string, value: unknown, resource?: vscode.Uri): Promise<void> {
    const config = settingsFor(resource);
    await config.update(key, value, writeTargetFor(config, key, resource !== undefined));
}

/**
 * Reads the user's own value of a setting, where config.get would return the
 * registered default. A value in a "[verse]" block does not count.
 */
export function explicitSetting(config: vscode.WorkspaceConfiguration, key: string): number | undefined {
    const info = config.inspect<number>(key);
    return info?.workspaceFolderValue ?? info?.workspaceValue ?? info?.globalValue;
}
