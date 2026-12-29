import * as vscode from "vscode";

/** Every Verse file of the workspace, as a glob pattern. */
export const VERSE_FILES = "**/*.verse";

/** The files that list the packages of a project. The server reads the whole project again when one changes. */
export const PROJECT_FILES = "**/*.{vproject,vpackage}";

/** Whether a URI names a Verse file on the disk, with the digests included. */
export function isVerseFile(uri: vscode.Uri): boolean {
    return uri.scheme === "file" && uri.fsPath.endsWith(".verse");
}
