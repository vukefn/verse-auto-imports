import * as path from "path";
import * as vscode from "vscode";
import { logger } from "../utils";
import { sameFsSegment } from "./pathCasing";

/** The Content folder that anchors every importable module location. */
const CONTENT_FOLDER = "Content";

/** The directory UEFN nests a project's plugins under. */
const PLUGINS_FOLDER = "Plugins";

/**
 * Where the project's Content root can sit inside a workspace folder, shallowest
 * first, as workspace-relative forward-slash paths with "" for the folder itself.
 * Below the top level only the root plugin's Content counts, as in `contentPlace`:
 * another plugin has a Verse path of its own.
 *
 * @param rootPluginName `plugins[bIsRoot].name` from the project file. A name with
 * a path separator or a relative segment is refused, because it could lead outside
 * the workspace folder.
 * @param projectFileDirectory the directory holding the `.uefnproject`, for a
 * workspace folder opened above or below it. A candidate outside the workspace
 * folder is dropped, because nothing may be written there.
 */
export function contentRootCandidates(workspaceFolderPath: string, rootPluginName: string | null, projectFileDirectory: string | null = null): string[] {
    // By the platform's case rule, because the stat that accepts the other
    // candidates ignores case on Windows.
    if (sameFsSegment(path.basename(workspaceFolderPath), CONTENT_FOLDER)) {
        return [""];
    }

    const candidates = [CONTENT_FOLDER];
    if (rootPluginName && /^[^\\/:*?"<>|]+$/.test(rootPluginName) && rootPluginName !== "." && rootPluginName !== "..") {
        if (projectFileDirectory) {
            const composed = path
                .relative(workspaceFolderPath, path.join(projectFileDirectory, PLUGINS_FOLDER, rootPluginName, CONTENT_FOLDER))
                .split(path.sep)
                .join("/");
            if (composed !== "" && composed.split("/")[0] !== ".." && !path.isAbsolute(composed)) {
                candidates.push(composed);
            }
        }
        candidates.push(`${PLUGINS_FOLDER}/${rootPluginName}/${CONTENT_FOLDER}`);
    }

    // The candidate from the project file can have any depth, and can repeat
    // another one.
    return [...new Set(candidates)].sort((a, b) => a.split("/").length - b.split("/").length);
}

/**
 * The project's absolute Content root inside a workspace folder, or null when the
 * folder holds none. Its spelling can differ in case from the one on disk, so
 * relate a file to it with `path.relative` and not by its prefix.
 */
export async function findContentRoot(workspaceFolder: { uri: vscode.Uri }, rootPluginName: string | null, projectFileDirectory: string | null = null): Promise<vscode.Uri | null> {
    for (const candidate of contentRootCandidates(workspaceFolder.uri.fsPath, rootPluginName, projectFileDirectory)) {
        if (candidate === "") {
            return workspaceFolder.uri;
        }

        const uri = vscode.Uri.joinPath(workspaceFolder.uri, candidate);
        try {
            const stat = await vscode.workspace.fs.stat(uri);

            // A bitmask: a symlink or a junction to a directory has the
            // SymbolicLink bit too.
            if ((stat.type & vscode.FileType.Directory) !== 0) {
                return uri;
            }
        } catch {
            // Absent, which is the ordinary answer for every candidate but one.
        }
    }

    logger.debug("contentRoot", `No Content root under ${workspaceFolder.uri.fsPath} (root plugin: ${rootPluginName ?? "none"})`);
    return null;
}

/**
 * The directory of a source file relative to the Content root, "" at the root
 * itself, or null when the file sits outside it. Both paths are absolute.
 */
export function toContentRelativeDir(sourceFileAbsolute: string, contentRootAbsolute: string): string | null {
    const belowRoot = path.relative(contentRootAbsolute, sourceFileAbsolute).replace(/\\/g, "/");

    // On Windows, `path.relative` returns a target on another drive as it is.
    if (belowRoot === ".." || belowRoot.startsWith("../") || path.isAbsolute(belowRoot)) {
        return null;
    }

    const lastSlash = belowRoot.lastIndexOf("/");
    return lastSlash === -1 ? "" : belowRoot.slice(0, lastSlash);
}
