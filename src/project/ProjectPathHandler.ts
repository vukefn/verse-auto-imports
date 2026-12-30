import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import { logger } from "../utils";

/**
 * The part of the `.uefnproject` JSON that this file models. The optional markers
 * guard against an editor version that omits a field.
 */
interface UEFNProjectFile {
    bindings?: {
        projectVersePath?: string;
        projectId?: string;
        modules?: Record<string, string>;
    };
    title?: string;
    plugins?: Array<{
        name: string;
        bIsRoot?: boolean;
        bIsPublic?: boolean;
    }>;
}

/**
 * A parsed project file with the directory it was read from, which anchors the
 * Content root at `<directory>/Plugins/<root plugin>/Content`.
 */
interface LocatedProjectFile {
    file: UEFNProjectFile;
    directory: string;
}

/** The cache key for a lookup that named no workspace folder. No folder's URI is empty. */
const WORKSPACE_SCOPE = "";

/** How far above a folder the search looks for the project file. */
const MAX_PARENT_LEVELS = 5;

/**
 * Resolves the project's Verse path and root plugin from its `.uefnproject` file. A
 * multi-root workspace can hold two projects, so each accessor answers for the one
 * that owns the given resource, or searches the whole workspace without one.
 */
export class ProjectPathHandler {
    /**
     * The parsed project file per workspace folder, keyed by the URI of the folder
     * searched from, because the one of the file is known only after the search.
     */
    private readonly projectFilesByScope = new Map<string, LocatedProjectFile>();

    /** The running search per scope key, shared with every caller that overlaps it. */
    private readonly searchesInFlight = new Map<string, Promise<LocatedProjectFile | null>>();

    /**
     * One anchored watcher per discovered project directory outside the workspace
     * folders, keyed by that directory. One is never removed, because it also sees
     * a deleted project file come back.
     */
    private readonly anchoredWatchers = new Map<string, vscode.FileSystemWatcher>();

    /** Whether {@link setupFileWatcher} is active, which gates all anchoring. */
    private watching = false;

    /**
     * The parsed `.uefnproject` that owns `resource`. Only a success is cached.
     *
     * @param resource a file in the project being asked about. Without one, or for
     * one outside every workspace folder, the whole workspace is searched.
     */
    async findAndParseProjectFile(resource?: vscode.Uri): Promise<UEFNProjectFile | null> {
        return (await this.findAndLocateProjectFile(resource))?.file ?? null;
    }

    /**
     * The directory holding the `.uefnproject` that owns `resource`, or null when
     * none was found. It can be above every workspace folder.
     *
     * @param resource see findAndParseProjectFile
     */
    async getProjectFileDirectory(resource?: vscode.Uri): Promise<string | null> {
        return (await this.findAndLocateProjectFile(resource))?.directory ?? null;
    }

    private async findAndLocateProjectFile(resource?: vscode.Uri): Promise<LocatedProjectFile | null> {
        const scope = resource ? vscode.workspace.getWorkspaceFolder(resource) : undefined;
        const key = scope ? scope.uri.toString() : WORKSPACE_SCOPE;

        const cached = this.projectFilesByScope.get(key);
        if (cached) {
            return cached;
        }

        const running = this.searchesInFlight.get(key);
        if (running) {
            return running;
        }

        const flight: Promise<LocatedProjectFile | null> = this.searchForProjectFile(scope)
            .then((projectFile) => {
                // A cache clear during the search dropped this flight, and its
                // result is then older than the file on disk.
                if (projectFile && this.searchesInFlight.get(key) === flight) {
                    this.projectFilesByScope.set(key, projectFile);
                }
                // Also for a dropped search, which can still name the right
                // directory to watch.
                if (projectFile) {
                    this.anchorProjectDirectory(projectFile.directory);
                }
                return projectFile;
            })
            .finally(() => {
                if (this.searchesInFlight.get(key) === flight) {
                    this.searchesInFlight.delete(key);
                }
            });
        this.searchesInFlight.set(key, flight);

        return flight;
    }

    /** The project file for `scope`, or else the first one in any workspace folder. */
    private async searchForProjectFile(scope: vscode.WorkspaceFolder | undefined): Promise<LocatedProjectFile | null> {
        const workspaceFolders = vscode.workspace.workspaceFolders;
        if (!workspaceFolders || workspaceFolders.length === 0) {
            logger.debug("ProjectPathHandler", "No workspace folders found");
            return null;
        }

        if (scope) {
            const own = await this.readProjectFileIn(scope);
            if (own !== undefined) {
                return own;
            }

            const above = await this.walkUpFrom(scope.uri);
            if (above) {
                return above;
            }
        }

        for (const folder of workspaceFolders) {
            // Already searched above.
            if (scope && folder.uri.toString() === scope.uri.toString()) {
                continue;
            }

            const found = await this.readProjectFileIn(folder);
            if (found !== undefined) {
                return found;
            }
        }

        const above = await this.walkUpFrom(workspaceFolders[0].uri);
        if (!above) {
            logger.debug("ProjectPathHandler", `No .uefnproject file found in workspace or parent directories (checked up to ${MAX_PARENT_LEVELS} levels)`);
        }

        return above;
    }

    /**
     * The project file directly in `folder`. Undefined when the folder holds none,
     * and the search goes on. Null when it does not parse, and the search ends: a
     * parent project's paths would be a wrong answer.
     */
    private async readProjectFileIn(folder: vscode.WorkspaceFolder): Promise<LocatedProjectFile | null | undefined> {
        const files = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, "*.uefnproject"), null, 1);

        if (files.length === 0) {
            return undefined;
        }

        const projectFilePath = files[0].fsPath;
        logger.debug("ProjectPathHandler", `Found .uefnproject file at: ${projectFilePath}`);

        try {
            return ProjectPathHandler.parseProjectFile(projectFilePath);
        } catch (error) {
            logger.debug("ProjectPathHandler", `Error parsing .uefnproject file: ${error}`);
            return null;
        }
    }

    /**
     * The project file in the nearest of the directories above `start`, or null
     * when none of them holds one. The folder the user opens is often below the
     * project file.
     *
     * A file that does not parse ends only its own level here, because it should
     * not hide a project above it.
     */
    private async walkUpFrom(start: vscode.Uri): Promise<LocatedProjectFile | null> {
        let currentDir = start.fsPath;

        for (let level = 0; level < MAX_PARENT_LEVELS; level++) {
            const parentDir = path.dirname(currentDir);

            if (parentDir === currentDir) {
                break;
            }

            try {
                // findFiles returns nothing outside the workspace.
                const entries = await vscode.workspace.fs.readDirectory(vscode.Uri.file(parentDir));
                const names = entries
                    .filter(([name, type]) => (type & vscode.FileType.File) !== 0 && name.endsWith(".uefnproject"))
                    .map(([name]) => name)
                    .sort();

                if (names.length > 0) {
                    // path.join would spell the directory differently from the one
                    // probed.
                    const projectFilePath = vscode.Uri.joinPath(vscode.Uri.file(parentDir), names[0]).fsPath;
                    logger.debug("ProjectPathHandler", `Found .uefnproject file in parent directory (${level + 1} level(s) up): ${projectFilePath}`);

                    return ProjectPathHandler.parseProjectFile(projectFilePath);
                }
            } catch (error) {
                logger.debug("ProjectPathHandler", `Error searching parent directory at level ${level + 1}: ${error}`);
            }

            currentDir = parentDir;
        }

        return null;
    }

    private static parseProjectFile(projectFilePath: string): LocatedProjectFile {
        return {
            file: JSON.parse(fs.readFileSync(projectFilePath, "utf8")) as UEFNProjectFile,
            directory: path.dirname(projectFilePath),
        };
    }

    /**
     * The project's Verse path, the prefix of every module in it:
     * `/vukefn@fortnite.com/MyGame`. Exactly as UEFN wrote it, without a trailing
     * slash added or removed.
     *
     * @param resource see findAndParseProjectFile
     */
    async getProjectVersePath(resource?: vscode.Uri): Promise<string | null> {
        const projectFile = await this.findAndParseProjectFile(resource);
        return projectFile?.bindings?.projectVersePath || null;
    }

    /**
     * The name of the root plugin, or null when the project file declares none.
     * Only the Content folder of this plugin answers to the project's Verse path;
     * another plugin has a path of its own.
     *
     * @param resource see findAndParseProjectFile
     */
    async getRootPluginName(resource?: vscode.Uri): Promise<string | null> {
        const projectFile = await this.findAndParseProjectFile(resource);
        return projectFile?.plugins?.find((plugin) => plugin.bIsRoot)?.name || null;
    }

    /** Drops the parsed project file of every folder, so the next read searches again. */
    clearCache(): void {
        this.projectFilesByScope.clear();
        // A search that still runs parsed the file from before this clear, so it
        // must not write to the cache.
        this.searchesInFlight.clear();
        logger.debug("ProjectPathHandler", "Cleared project path cache");
    }

    private readonly handleProjectFileEvent = () => {
        this.clearCache();
        logger.debug("ProjectPathHandler", "Project file changed, cache cleared");
    };

    /**
     * Watches `directory` for `.uefnproject` events when it is outside the
     * workspace folders, where the string-glob watcher reports nothing.
     */
    private anchorProjectDirectory(directory: string): void {
        if (!this.watching || this.anchoredWatchers.has(directory)) {
            return;
        }
        if (vscode.workspace.getWorkspaceFolder(vscode.Uri.file(directory))) {
            return;
        }

        const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(directory), "*.uefnproject"));
        watcher.onDidChange(this.handleProjectFileEvent);
        watcher.onDidCreate(this.handleProjectFileEvent);
        watcher.onDidDelete(this.handleProjectFileEvent);

        this.anchoredWatchers.set(directory, watcher);
        logger.debug("ProjectPathHandler", `Watching project directory outside the workspace: ${directory}`);
    }

    /**
     * Starts clearing the cache whenever a `.uefnproject` file is created, changed
     * or deleted. Call it once per handler, and dispose the returned handle.
     *
     * A project outside the workspace folders gets a watcher of its own, here or
     * when a later search finds it.
     */
    setupFileWatcher(): vscode.Disposable {
        const watcher = vscode.workspace.createFileSystemWatcher("**/*.uefnproject");

        watcher.onDidChange(this.handleProjectFileEvent);
        watcher.onDidCreate(this.handleProjectFileEvent);
        watcher.onDidDelete(this.handleProjectFileEvent);

        this.watching = true;
        for (const located of this.projectFilesByScope.values()) {
            this.anchorProjectDirectory(located.directory);
        }

        return {
            dispose: () => {
                this.watching = false;
                watcher.dispose();
                for (const anchored of this.anchoredWatchers.values()) {
                    anchored.dispose();
                }
                this.anchoredWatchers.clear();
            },
        };
    }
}
