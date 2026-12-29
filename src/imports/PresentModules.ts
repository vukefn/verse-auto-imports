import * as path from "path";
import * as vscode from "vscode";
import { logger } from "../utils";
import { maskCommentsAndStrings } from "../utils/verseText";
import { findExplicitModuleDeclarations } from "../visibility/moduleDeclarations";
import { LINE_SPLIT, scanModuleAliases, scanModuleImports } from "./ImportScanner";
import { isInProject, nameInPath, pathSegments, referenceSegments } from "./importPaths";
import { ProjectRoot } from "./relativeForm";
import { SymbolLookup } from "./SymbolLookup";

/** The digests that UEFN writes for the modules of a project's assets: `<project>-Assets.digest.verse`, and `Assets.digest.verse` before UEFN 44.00. */
const ASSETS_DIGESTS = "**/*Assets.digest.verse";

/** The first comment of a digest that names a path of its project. */
const DIGEST_VERSE_PATH = /^\s*# (?:Verse|Module import) path: (\/\S+)/m;

/** A module that a relative reference can mean. */
export interface PresentMeaning {
    path: string;
    /** False when the reference starts here, and one of its later names is no module. */
    isDeclared: boolean;
}

/** What a relative reference can mean from one place in a file. */
export interface PresentMeanings {
    modules: PresentMeaning[];
    /** The definitions that are no module and have the first name of the reference, such as a class. */
    others: string[];
}

/** A relative reference, and the line of the `using` that has it. */
export interface PlacedReference {
    reference: string;
    line: number;
}

/** How often the files are read again when one changes in the editor meanwhile. */
const MAX_READS = 3;

/**
 * What each reference means in the present files, or undefined when that cannot
 * be told. The answer is of one state of the editor.
 *
 * @param references Finds the references in the text as it is at the call, because an edit can move them.
 * @param folderModule The module that the folder of the file is.
 */
export async function presentMeanings(
    document: vscode.TextDocument,
    references: () => readonly PlacedReference[],
    folderModule: string,
    project: ProjectRoot,
    symbols: SymbolLookup,
): Promise<(PresentMeanings | undefined)[]> {
    for (let i = 0; i < MAX_READS; i++) {
        const before = editorState();
        const lines = document.getText().split(LINE_SPLIT);
        const modules = new PresentModules(project, symbols);
        const meanings = await Promise.all(
            references().map(async ({ reference, line }) => {
                try {
                    return await modules.meaningsAt(reference, lines, line, folderModule);
                } catch (error) {
                    logger.debug("PresentModules", `Could not look up ${reference}: ${error}`);
                    return undefined;
                }
            }),
        );
        if (editorState() === before) return meanings;
    }
    return references().map(() => undefined);
}

/** A text that changes with every edit, opening, closing and save of a Verse file. */
function editorState(): string {
    return openVerseFiles()
        .map(({ uri, version, isDirty }) => `${uri.toString()} ${version} ${isDirty}`)
        .join("\n");
}

function openVerseFiles(): vscode.TextDocument[] {
    return vscode.workspace.textDocuments.filter(({ uri }) => uri.scheme === "file" && uri.fsPath.endsWith(".verse"));
}

/** What one Verse file declares for the module that its folder is. */
interface Source {
    /** The chain of each `module` in the file, joined with "/". */
    modules: ReadonlySet<string>;
    /** The path that each module alias of the file stands for. */
    aliases: ReadonlyMap<string, string>;
    /** The text without its comments and strings. */
    code: string;
}

interface Folder {
    path: string;
    directories: ReadonlySet<string>;
    sources: Source[];
}

/**
 * The modules of a project as its files are now: the text of the editor for a
 * file with unsaved changes, and the disk for every other one. The language
 * server can still have an older state of both.
 *
 * Only the folders and files that can declare a module that is asked for are
 * read, once each, so one instance serves one check. A file that cannot be read
 * rejects the question, because the module can be in it.
 */
class PresentModules {
    private readonly folders = new Map<string, Promise<Folder | undefined>>();
    private assetModules: Promise<ReadonlySet<string>> | undefined;
    private readonly unsaved = openVerseFiles().filter(({ isDirty }) => isDirty);

    constructor(
        private readonly project: ProjectRoot,
        private readonly symbols: SymbolLookup,
    ) {}

    async meaningsAt(reference: string, lines: string[], line: number, folderModule: string): Promise<PresentMeanings> {
        const scopes = await this.scopesAt(lines, line, folderModule);
        const first = referenceSegments(reference)[0].text;
        const others = await Promise.all(scopes.map(async (scope) => ((await this.definesOther(first, scope)) ? [`${scope}/${first}`] : [])));
        return { modules: await this.meaningsOf(reference, scopes), others: others.flat() };
    }

    /**
     * The scopes in which a `using` on `line` looks for the first name of a
     * relative path: the module of the file's folder, the modules around it, and
     * what each `using` above it imports. One below it adds nothing.
     */
    private async scopesAt(lines: string[], line: number, folderModule: string): Promise<string[]> {
        const names = this.namesInProject(folderModule);
        const scopes = names.map((_, i) => this.pathOf(names.slice(0, names.length - i)));
        scopes.push(this.project.versePath);
        for (const { path: imported } of scanModuleImports(lines).filter(({ startLine }) => startLine < line)) {
            const paths = imported.startsWith("/") ? [imported] : (await this.meaningsOf(imported, scopes)).map((meaning) => meaning.path);
            scopes.push(...paths.map((module) => this.inOneSpelling(module)).filter((module) => !scopes.includes(module)));
        }
        return scopes;
    }

    /** Every module that a relative reference can mean from `scopes`. The compiler calls a reference ambiguous when its first name has two meanings, whatever follows it. */
    private async meaningsOf(reference: string, scopes: readonly string[]): Promise<PresentMeaning[]> {
        const [first, ...rest] = referenceSegments(reference).map(({ text }) => text);
        const starts = (await Promise.all(scopes.map((scope) => this.modulesNamed(first, scope)))).flat();
        return Promise.all(
            starts.map(async (start) => {
                const modules = rest.map((_, i) => [start, ...rest.slice(0, i + 1)].join("/"));
                const areDeclared = await Promise.all(modules.map((module) => this.isDeclared(module)));
                return { path: modules[modules.length - 1] ?? start, isDeclared: areDeclared.every(Boolean) };
            }),
        );
    }

    /** Whether a file of a folder module defines `name` as something other than a module. The server alone knows the definitions inside an explicit module. */
    private async definesOther(name: string, scope: string): Promise<boolean> {
        if (!this.isOwn(scope)) return false;
        const definition = new RegExp(`^(?:var(?:<[^<>]*>)*\\s+)?(?:\\([^()]*:\\)\\s*)?${name.replace(/[^\w]/g, "\\$&")}(?:\\s*<[^<>]*>)*\\s*(?!:=\\s*(?:module|import)\\b)[:(]`, "m");
        const folder = await this.folderAt(this.namesInProject(scope));
        return !!folder?.sources.some(({ code }) => definition.test(code));
    }

    /** The module `name` of a scope, and the ones that an alias `name` in it stands for. */
    private async modulesNamed(name: string, scope: string): Promise<string[]> {
        const module = `${scope}/${name}`;
        const own = (await this.isDeclared(module)) ? [module] : [];
        if (!this.isOwn(scope)) return own;
        const folder = await this.folderAt(this.namesInProject(scope));
        return [...own, ...(folder?.sources.flatMap(({ aliases }) => aliases.get(name) ?? []) ?? []).map((aliased) => this.inOneSpelling(aliased))];
    }

    private async isDeclared(module: string): Promise<boolean> {
        if (!this.isOwn(module)) return this.isListed(module);

        const names = this.namesInProject(module);
        // The outer names can be folders, and the others modules in a file of the last one.
        for (let depth = 0; depth < names.length; depth++) {
            const folder = await this.folderAt(names.slice(0, depth));
            const chain = names.slice(depth).join("/");
            if (folder?.sources.some(({ modules }) => modules.has(chain))) return true;
        }
        this.assetModules ??= this.readAssetModules();
        return (await this.assetModules).has(names.join("/")) || this.isFolderModule(names);
    }

    /** Whether the server lists a module outside the project. Those are in digests of Epic, which do not change while VS Code is open. */
    private async isListed(module: string): Promise<boolean> {
        const name = nameInPath(module);
        const owners = await this.symbols.ownersOf(name);
        if (!owners) throw new Error(`The server did not list ${name}`);
        return owners.includes(module.slice(0, -name.length - 1));
    }

    /** A folder is a module when it has a Verse file at any depth. */
    private async isFolderModule(names: readonly string[]): Promise<boolean> {
        const folder = await this.folderAt(names);
        if (!folder) return false;
        if (folder.sources.length > 0 || this.unsaved.some(({ uri }) => isBelow(folder.path, uri.fsPath))) return true;
        return (await vscode.workspace.findFiles(new vscode.RelativePattern(vscode.Uri.file(folder.path), "**/*.verse"), null, 1)).length > 0;
    }

    private folderAt(names: readonly string[]): Promise<Folder | undefined> {
        const key = names.join("/");
        let folder = this.folders.get(key);
        if (!folder) {
            folder = this.readFolder(names);
            this.folders.set(key, folder);
        }
        return folder;
    }

    /** Undefined when there is no such folder in exactly this spelling, which the disk alone does not say on Windows. */
    private async readFolder(names: readonly string[]): Promise<Folder | undefined> {
        if (names.length > 0) {
            const parent = await this.folderAt(names.slice(0, -1));
            if (!parent?.directories.has(names[names.length - 1])) return undefined;
        }

        const folderPath = path.join(this.project.contentFolder, ...names);
        const unsaved = this.unsaved.filter(({ uri }) => isBelow(folderPath, uri.fsPath));
        const unsavedNames = unsaved.map(({ uri }) => path.relative(folderPath, uri.fsPath).split(path.sep));
        const entries = await this.readEntries(folderPath, unsaved.length > 0);
        const files = entries.filter(([name, type]) => (type & vscode.FileType.Directory) === 0 && name.endsWith(".verse")).map(([name]) => name);
        const directories = entries.filter(([, type]) => (type & vscode.FileType.Directory) !== 0).map(([name]) => name);
        const texts = new Map<string, Promise<string> | string>(files.map((name) => [name, readText(path.join(folderPath, name))]));
        unsaved.forEach((document, i) => {
            if (unsavedNames[i].length === 1) texts.set(unsavedNames[i][0], document.getText());
        });
        return {
            path: folderPath,
            directories: new Set([...directories, ...unsavedNames.filter(({ length }) => length > 1).map(([name]) => name)]),
            sources: (await Promise.all(texts.values())).map(toSource),
        };
    }

    /** @param canBeGone Whether only the editor can still have the folder. */
    private async readEntries(folderPath: string, canBeGone: boolean): Promise<[string, vscode.FileType][]> {
        try {
            return await vscode.workspace.fs.readDirectory(vscode.Uri.file(folderPath));
        } catch (error) {
            if (canBeGone) return [];
            throw error;
        }
    }

    private async readAssetModules(): Promise<ReadonlySet<string>> {
        const digests = await vscode.workspace.findFiles(ASSETS_DIGESTS, null);
        const texts = await Promise.all(digests.map(({ fsPath }) => readText(fsPath)));
        const own = texts.filter((text) => {
            const versePath = DIGEST_VERSE_PATH.exec(text)?.[1];
            return versePath === undefined || this.isOwn(versePath);
        });
        return new Set(own.flatMap((text) => [...modulesIn(text)]));
    }

    private isOwn(module: string): boolean {
        return isInProject(module, this.project.versePath);
    }

    private namesInProject(module: string): string[] {
        return pathSegments(module).slice(pathSegments(this.project.versePath).length);
    }

    private pathOf(names: readonly string[]): string {
        return [this.project.versePath, ...names].join("/");
    }

    /** The project's own path can have another case in a `using`. */
    private inOneSpelling(module: string): string {
        return this.isOwn(module) ? this.pathOf(this.namesInProject(module)) : module;
    }
}

function toSource(text: string): Source {
    return { modules: modulesIn(text), aliases: scanModuleAliases(text.split(LINE_SPLIT)), code: maskCommentsAndStrings(text) };
}

function modulesIn(text: string): ReadonlySet<string> {
    return new Set(findExplicitModuleDeclarations(text).map(({ chain }) => chain.join("/")));
}

function isBelow(folder: string, file: string): boolean {
    const relative = path.relative(folder, file);
    return !relative.startsWith("..") && !path.isAbsolute(relative);
}

async function readText(fsPath: string): Promise<string> {
    return new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.file(fsPath)));
}
