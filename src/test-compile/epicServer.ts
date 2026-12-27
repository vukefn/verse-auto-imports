import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/** Overrides the search below with the path of one server executable. */
export const SERVER_PATH_VARIABLE = "VERSE_LSP_PATH";

const EXTENSION_FOLDER = /^epicgames\.verse-(\d+)\.(\d+)\.(\d+)(?:-|$)/i;

/** Where the server sits in Epic's extension, for the platforms it ships. */
const SERVER_IN_EXTENSION: Partial<Record<NodeJS.Platform, string>> = {
    win32: "bin/Win64/verse-lsp.exe",
    darwin: "bin/Mac/verse-lsp",
    linux: "bin/Linux/verse-lsp",
};

/**
 * The Epic extension folders among `folderNames`, newest build first.
 *
 * The last component of the version is the Fortnite changelist, and only that
 * one orders the builds: Epic went from 1.0.x back to 0.0.x, so an ordinary
 * version comparison picks an old server.
 */
export function newestFirst(folderNames: readonly string[]): string[] {
    const changelist = (name: string): number => Number(EXTENSION_FOLDER.exec(name)?.[3]);
    return folderNames.filter((name) => EXTENSION_FOLDER.test(name)).sort((a, b) => changelist(b) - changelist(a));
}

/** The server to compile with. Throws, and says what to do, when there is none. */
export function findEpicServer(env: NodeJS.ProcessEnv = process.env, extensionsFolder = path.join(os.homedir(), ".vscode", "extensions")): string {
    const configured = env[SERVER_PATH_VARIABLE];
    if (configured) {
        if (!fs.existsSync(configured)) {
            throw new Error(`Nothing was compiled: ${SERVER_PATH_VARIABLE} names a file that does not exist: ${configured}`);
        }
        return configured;
    }

    const serverInExtension = SERVER_IN_EXTENSION[process.platform];
    const folders = fs.existsSync(extensionsFolder) ? newestFirst(fs.readdirSync(extensionsFolder)) : [];
    const server = serverInExtension && folders.map((folder) => path.join(extensionsFolder, folder, serverInExtension)).find((candidate) => fs.existsSync(candidate));
    if (!server) {
        throw new Error(`Nothing was compiled: no Verse language server found. Install Epic's Verse extension in VS Code, or set ${SERVER_PATH_VARIABLE} to the path of verse-lsp.`);
    }
    return server;
}
