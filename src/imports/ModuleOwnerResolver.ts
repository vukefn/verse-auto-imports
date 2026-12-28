import * as path from "path";
import * as vscode from "vscode";
import { logger } from "../utils";
import { findExplicitModuleDeclarations } from "../visibility/moduleDeclarations";
import { declarationOf, findModuleBody } from "./moduleBody";
import { SymbolLookup, withinLimit } from "./SymbolLookup";

/** The document a compiler message was reported on. */
export type MessageDocument = Pick<vscode.TextDocument, "uri" | "getText">;

/** An import that brings a suggested name into scope. */
export interface ResolvedImport {
    path: string;
    /** The module of the file whose body the import goes into, outermost name first. Absent for the top of the file. */
    moduleChain?: string[];
}

/** The scope that the compiler names for the error, as in "Used inside function /vukefn@fortnite.com/MyGame/Shop/Open." */
const ERROR_SCOPE = /^Used inside [^/\n]*(\/.+)\.\s*$/m;

/** A project's own Verse path is its account and its name, as in `/vukefn@fortnite.com/MyGame`. */
const PROJECT_PATH_LENGTH = 2;

/** Where a compiler error is, in Verse paths and on disk. */
interface ErrorPlace {
    scope: string[];
    /** The module of the file itself, which its folder gives. */
    fileModule: string[];
    /** The folder that the project's Verse path answers to. */
    contentFolder: string;
}

/**
 * The imports that can bring `name` into scope, one for each module that
 * defines it and fits the module path in the compiler's text. Undefined when
 * the server does not know, so that the caller has only the text.
 *
 * The text is relative to a module around the error. The compiler also cuts the
 * scope of the error from a path that starts with the same characters: inside
 * the function `Shop`, `ShopUI` is `UI`.
 *
 * @param statedPath The module path in the compiler's text, e.g. `Systems.Combat`.
 */
export async function resolveSuggestedModule(name: string, statedPath: string, errorMessage: string, document: MessageDocument, symbols: SymbolLookup): Promise<ResolvedImport[] | undefined> {
    const place = placeOf(errorMessage, document.uri);
    const owners = (await symbols.ownersOf(name))?.filter((owner) => canName(statedPath, owner, place)) ?? [];
    if (owners.length === 0) {
        logger.debug("ModuleOwnerResolver", `No module found for ${name} that ${statedPath} can name`);
        return undefined;
    }

    return Promise.all(owners.map((owner) => importOf(owner, place, document, symbols)));
}

function canName(statedPath: string, owner: string, place: ErrorPlace | undefined): boolean {
    const ending = statedPath.replace(/\./g, "/");
    if (!owner.endsWith(ending)) {
        return false;
    }
    const cut = owner.slice(0, -ending.length);
    if (!place) {
        return cut.endsWith("/");
    }
    const scope = `/${place.scope.join("/")}`;
    return cut === scope || (cut.endsWith("/") && segmentsOf(cut).length >= PROJECT_PATH_LENGTH && `${scope}/`.startsWith(cut));
}

async function importOf(owner: string, place: ErrorPlace | undefined, document: MessageDocument, symbols: SymbolLookup): Promise<ResolvedImport> {
    if (!place) {
        return { path: owner };
    }
    const target = segmentsOf(owner);
    const moduleChain = moduleThatMustHoldImport(target, place, document.getText());
    const importingModule = [...place.fileModule, ...(moduleChain ?? [])];
    return { path: (await relativePath(target, importingModule, place.contentFolder, symbols)) ?? owner, moduleChain };
}

/**
 * The module of the file whose body must hold an import of `target`, because a
 * module on the way to it is internal and the top of the file cannot reach it.
 * Undefined when the top of the file is the place, and also when no body that
 * holds the error reaches the target or has room for the import.
 */
function moduleThatMustHoldImport(target: string[], { scope, fileModule }: ErrorPlace, text: string): string[] | undefined {
    if (commonLength(target, fileModule) < fileModule.length) {
        return undefined;
    }
    const targetChain = target.slice(fileModule.length);
    const declarations = findExplicitModuleDeclarations(text);
    const declarationsOnPath = targetChain.map((_, index) => declarationOf(targetChain.slice(0, index + 1), declarations));
    // A module declared in another file is not this function's concern.
    if (declarationsOnPath.some((declaration) => declaration === undefined)) {
        return undefined;
    }

    // A module reaches its own children whatever their access is, so only the
    // names below the first one must be public.
    const isReachableFrom = (chainLength: number): boolean => declarationsOnPath.slice(chainLength + 1).every((declaration) => declaration?.visibility?.keyword === "public");
    const sharedLength = commonLength(targetChain, scope.slice(fileModule.length));
    if (isReachableFrom(0) || sharedLength === 0 || sharedLength === targetChain.length || !isReachableFrom(sharedLength)) {
        return undefined;
    }
    const moduleChain = targetChain.slice(0, sharedLength);
    return findModuleBody(text, moduleChain) && moduleChain;
}

/**
 * `target` as `importingModule` names it, or undefined when that could have a
 * second meaning. Any other definition with the first name counts, because an
 * import can bring it into scope.
 */
async function relativePath(target: string[], importingModule: string[], contentFolder: string, symbols: SymbolLookup): Promise<string | undefined> {
    const parentLength = commonLength(target, importingModule);
    if (parentLength < PROJECT_PATH_LENGTH || parentLength === target.length) {
        return undefined;
    }

    const firstName = target[parentLength];
    const [owners, folders] = await Promise.all([symbols.ownersOf(firstName), foldersNamed(firstName)]);
    if (!owners || !folders) {
        return undefined;
    }
    const parent = `/${target.slice(0, parentLength).join("/")}`;
    const ownFolder = path.join(contentFolder, ...target.slice(PROJECT_PATH_LENGTH, parentLength + 1));
    const hasOneMeaning = owners.every((owner) => owner === parent) && folders.every((folder) => path.relative(folder, ownFolder) === "");
    return hasOneMeaning ? target.slice(parentLength).join(".") : undefined;
}

/** The workspace folders called `name` that hold Verse files, at any depth. Undefined when the search takes too long. */
async function foldersNamed(name: string): Promise<string[] | undefined> {
    const files = await withinLimit(vscode.workspace.findFiles(`**/${name}/**/*.verse`), `the folders called ${name}`);
    return files?.flatMap(({ fsPath }) => {
        const names = path.dirname(fsPath).split(path.sep);
        return names.flatMap((folder, index) => (folder === name ? [names.slice(0, index + 1).join(path.sep)] : []));
    });
}

/** Undefined when the message does not name the scope of the error. */
function placeOf(errorMessage: string, uri: vscode.Uri): ErrorPlace | undefined {
    const scopePath = ERROR_SCOPE.exec(errorMessage)?.[1];
    if (scopePath === undefined) {
        return undefined;
    }
    const scope = segmentsOf(scopePath);
    const folder = path.dirname(uri.fsPath);
    const folderNames = folder.split(path.sep);

    // The scope goes on into the modules and classes of the file, so the
    // longest run of folders that it repeats is the module of the file.
    let depth = scope.length - PROJECT_PATH_LENGTH;
    while (depth > 0 && commonLength(scope.slice(PROJECT_PATH_LENGTH), folderNames.slice(-depth)) < depth) {
        depth--;
    }
    depth = Math.max(depth, 0);
    return {
        scope,
        fileModule: scope.slice(0, PROJECT_PATH_LENGTH + depth),
        contentFolder: path.resolve(folder, ...Array<string>(depth).fill("..")),
    };
}

function segmentsOf(versePath: string): string[] {
    return versePath.split("/").filter((segment) => segment !== "");
}

function commonLength(a: readonly string[], b: readonly string[]): number {
    const firstDifference = a.findIndex((segment, index) => segment !== b[index]);
    return firstDifference === -1 ? a.length : firstDifference;
}
