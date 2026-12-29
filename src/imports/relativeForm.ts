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
export type RelativeForm =
    | {
          reference: string;
          /** Whether the lookup found the module that the reference starts with. False says that the absolute path can be wrong. */
          isFound: boolean;
      }
    | { reason: string };

/**
 * The reference by which the module at `scopePath` can import `modulePath`.
 *
 * There is one only when the first name of the reference has no second
 * meaning. Any other definition or folder with that name counts as a second
 * one, wherever it is, because an import can bring it into scope. The lookup
 * does not list module aliases: `aliases` holds those of the importing file,
 * and one of another file goes unnoticed.
 */
export async function relativeForm(modulePath: string, scopePath: string, project: ProjectRoot, symbols: SymbolLookup, aliases: ReadonlySet<string>): Promise<RelativeForm> {
    const reference = isInProject(modulePath, project.versePath) ? relativeReference(modulePath, scopePath, project.versePath) : null;
    if (reference === null) {
        return { reason: "Only modules inside this project have a relative path." };
    }

    const names = pathSegments(modulePath);
    const firstIndex = names.length - referenceSegments(reference).length;
    const firstName = names[firstIndex];
    if (aliases.has(firstName)) {
        return { reason: `'${firstName}' is also the name of a module alias in this file.` };
    }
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
    const otherFolder = folders.find((folder) => path.relative(folder, ownFolder) !== "" && !isAtOrAbove(folder, project.contentFolder));
    if (otherFolder !== undefined) {
        return { reason: secondMeaning(firstName, folderName(otherFolder, project)) };
    }
    return { reference, isFound: owners.length > 0 || folders.some((folder) => path.relative(folder, ownFolder) === "") };
}

/** A folder of the disk that holds the Content root is no module, whatever its name is. */
function isAtOrAbove(folder: string, contentFolder: string): boolean {
    return /^(\.\.([\\/]|$))*$/.test(path.relative(contentFolder, folder));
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
