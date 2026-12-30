import * as vscode from "vscode";
import { settingsFor } from "./settings";

/**
 * The facts that identify a build and cannot change while the window is open.
 * SessionState has the others.
 */
export interface EnvironmentSnapshot {
    extensionVersion: string;
    vscodeVersion: string;
    platform: string;
}

/**
 * The facts that can change during a session, so read them where they are reported.
 * They hold no folder name, path or URI, because people attach an exported log to
 * bug reports.
 */
export interface SessionState {
    workspaceShape: string;
    settings: Record<string, string>;
}

/**
 * The settings that change import behavior, reported in the log. Each key must be
 * in the package.json contribution, or the log says "undefined" for it.
 */
export const REPORTED_SETTINGS = ["general.autoImport", "behavior.importSyntax", "behavior.importGrouping", "behavior.preserveImportLocations", "behavior.sortImportsAlphabetically"] as const;

/**
 * Describes the workspace without its location. Digests are found differently in a
 * multi-root workspace.
 */
export function describeWorkspaceShape(folderCount: number, hasWorkspaceFile: boolean): string {
    if (folderCount === 0) {
        return hasWorkspaceFile ? "workspace file, no folders" : "no folder open";
    }
    if (folderCount === 1) {
        return hasWorkspaceFile ? "workspace file, 1 folder" : "single folder";
    }
    return `multi-root (${folderCount} folders)`;
}

/** Reads the session facts as they are now. Do not cache the result. */
export function readSessionState(): SessionState {
    const config = settingsFor();
    const settings: Record<string, string> = {};
    for (const key of REPORTED_SETTINGS) {
        // VS Code does not enforce a setting's type, and a newline in a value would
        // forge a header line.
        settings[key] = String(config.get(key)).replace(/[\r\n]+/g, " ");
    }

    return {
        workspaceShape: describeWorkspaceShape(vscode.workspace.workspaceFolders?.length ?? 0, vscode.workspace.workspaceFile !== undefined),
        settings,
    };
}

/** Reads the build facts from the host, once at activation. */
export function collectEnvironment(context: vscode.ExtensionContext): EnvironmentSnapshot {
    return {
        // Absent on a host older than the declared engine.
        extensionVersion: context.extension?.packageJSON?.version ?? "unknown",
        vscodeVersion: vscode.version,
        platform: process.platform,
    };
}

/** The host half of the activation line, which already starts with the version. */
export function formatHostSummary(snapshot: EnvironmentSnapshot, state: SessionState): string {
    return `VS Code ${snapshot.vscodeVersion}, ${snapshot.platform}, ${state.workspaceShape}`;
}

/**
 * The block for the exported log's header. It repeats the facts of the activation,
 * because a long session pushes those entries out of the buffer.
 */
export function formatEnvironmentLines(snapshot: EnvironmentSnapshot, state: SessionState): string[] {
    return [
        `Extension: ${snapshot.extensionVersion}`,
        `VS Code: ${snapshot.vscodeVersion}`,
        `Platform: ${snapshot.platform}`,
        `Workspace (at export): ${state.workspaceShape}`,
        "Settings (at export):",
        ...Object.entries(state.settings).map(([key, value]) => `  ${key}=${value}`),
    ];
}
