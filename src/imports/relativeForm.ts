import * as path from "path";
import * as vscode from "vscode";
import { isInProject, namesSameModule, pathSegments, referenceSegments, relativeReference } from "./importPaths";
import { SymbolLookup } from "./SymbolLookup";

/** A project, by its own Verse path and the folder that this path answers to. */
export interface ProjectRoot {
    versePath: string;
    contentFolder: string;
}

/** The relative reference to a module, or the sentence that tells the user why it needs its absolute path. */
export type RelativeForm = { reference: string } | { reason: string };

/**
 * The reference by which the module at `scopePath` can import `modulePath`.
 *
 * There is one only when the first name of the reference has exactly one
 * meaning. Any other definition or folder with that name counts as a second
 * one, wherever it is, because an import can bring it into scope. The lookup
 * does not list module aliases, so one with that name goes unnoticed.
 */
export async function relativeForm(modulePath: string, scopePath: string, project: ProjectRoot, symbols: SymbolLookup): Promise<RelativeForm> {
    const reference = isInProject(modulePath, project.versePath) ? relativeReference(modulePath, scopePath, project.versePath) : null;
    if (reference === null) {
        return { reason: "Only modules inside this project have a relative path." };
    }

    const names = pathSegments(modulePath);
    const firstIndex = names.length - referenceSegments(reference).length;
    const firstName = names[firstIndex];
    const isReady = await symbols.isReady();
    const [owners, folders] = isReady ? await Promise.all([symbols.ownersOf(firstName), symbols.foldersNamed(firstName)]) : [];
    if (!owners || !folders) {
        return { reason: "The Verse language server did not answer in time. Try again in a moment." };
    }

    const parent = `/${names.slice(0, firstIndex).join("/")}`;
    const otherOwner = owners.find((owner) => !namesSameModule(owner, parent, project.versePath));
    if (otherOwner !== undefined) {
        return { reason: secondMeaning(firstName, `${otherOwner}/${firstName}`) };
    }
    const ownFolder = path.join(project.contentFolder, ...names.slice(pathSegments(project.versePath).length, firstIndex + 1));
    const otherFolder = folders.find((folder) => path.relative(folder, ownFolder) !== "");
    if (otherFolder !== undefined) {
        return { reason: secondMeaning(firstName, folderName(otherFolder, project)) };
    }
    return owners.length + folders.length > 0 ? { reference } : { reason: `No module named '${firstName}' was found at this path.` };
}

function secondMeaning(name: string, other: string): string {
    return `'${name}' could also mean ${other}.`;
}

/** The Verse path of a folder of the project, or the path in the workspace of one outside it. */
function folderName(folder: string, { versePath, contentFolder }: ProjectRoot): string {
    const relative = path.relative(contentFolder, folder);
    const isOutside = relative.startsWith("..") || path.isAbsolute(relative);
    return isOutside ? vscode.workspace.asRelativePath(folder) : [versePath, ...relative.split(path.sep)].join("/");
}
