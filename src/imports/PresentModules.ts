import * as path from "path";
import * as vscode from "vscode";
import { sameFsSegment } from "../services/pathCasing";
import { logger } from "../utils";
import { moduleStatements } from "../visibility/moduleDeclarations";
import { scanModuleImports } from "./ImportScanner";
import { LINE_SPLIT } from "./lineClassification";
import { moduleAliasIn } from "./moduleAliases";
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
    /** False when the reference or an alias leads here, and there is no such module. */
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

/** What one part of a module defines directly, other than modules with a body. */
interface ModulePart {
    /** The names of its definitions that are no module alias. */
    others: ReadonlySet<string>;
    /** The path that each module alias stands for. */
    aliases: ReadonlyMap<string, string>;
}

/** Brackets with what is in them, down to a third level. */
const bracketed = (inner: string) => `[({](?:[^(){}]|${inner})*[)}]`;
const BRACKETS = bracketed(bracketed(bracketed("(?!)")));

/**
 * The name that a statement defines, in group 1, after its attributes. The
 * method of another type, `(Item:item).Shop()`, is no meaning of `Shop` alone
 * and does not match.
 */
const DEFINITION = new RegExp(`^(?:@\\w+\\b(?:\\s*${BRACKETS})*\\s*)*(?:var(?:<[^<>]*>)*\\s+)?(?:\\((?:[^()']|'[^']*')*:\\)\\s*)?([A-Za-z_]\\w*(?:'[^']*')?)(?:\\s*<[^<>]*>)*\\s*[:(]`);

/** What one Verse file has: a part of its folder's module at "", and of each explicit module at its names, joined with "/". */
type Source = ReadonlyMap<string, ModulePart>;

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
    private assets: Promise<Source[]> | undefined;
    private readonly unsaved = openVerseFiles().filter(({ isDirty }) => isDirty);

    constructor(
        private readonly project: ProjectRoot,
        private readonly symbols: SymbolLookup,
    ) {}

    async meaningsAt(reference: string, lines: string[], line: number, folderModule: string): Promise<PresentMeanings> {
        const scopes = await this.scopesAt(lines, line, folderModule);
        const first = referenceSegments(reference)[0].text;
        const others = await Promise.all(scopes.map(async (scope) => ((await this.partsOf(scope)).some((part) => part.others.has(first)) ? [`${scope}/${first}`] : [])));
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
        let meanings = (await Promise.all(scopes.map((scope) => this.modulesNamed(first, scope)))).flat();
        for (const name of rest) {
            const next = meanings.map(async ({ path: outer, isDeclared }) => {
                const inner = isDeclared ? await this.modulesNamed(name, outer) : [];
                return inner.length > 0 ? inner : [{ path: `${outer}/${name}`, isDeclared: false }];
            });
            meanings = (await Promise.all(next)).flat();
        }
        return meanings;
    }

    /** The module `name` of a scope, and the ones that an alias `name` in it stands for. An alias of a module outside the project is taken at its word. */
    private async modulesNamed(name: string, scope: string): Promise<PresentMeaning[]> {
        const module = `${scope}/${name}`;
        const aliased = (await this.partsOf(scope)).flatMap(({ aliases }) => aliases.get(name) ?? []).map((target) => this.inOneSpelling(target));
        return [
            ...((await this.isDeclared(module)) ? [{ path: module, isDeclared: true }] : []),
            ...(await Promise.all(aliased.map(async (target) => ({ path: target, isDeclared: !this.isOwn(target) || (await this.isDeclared(target)) })))),
        ];
    }

    /** The parts that the files and the assets digest have of a module. None for one outside the project. */
    private async partsOf(module: string): Promise<ModulePart[]> {
        if (!this.isOwn(module)) return [];

        const names = this.namesInProject(module);
        const parts: ModulePart[] = [];
        // The outer names can be folders, and the others modules in a file of the last one.
        for (let depth = 0; depth <= names.length; depth++) {
            const folder = await this.folderAt(names.slice(0, depth));
            const chain = names.slice(depth).join("/");
            parts.push(...(folder?.sources ?? []).flatMap((source) => source.get(chain) ?? []));
        }
        this.assets ??= this.readAssets();
        return [...parts, ...(await this.assets).flatMap((source) => source.get(names.join("/")) ?? [])];
    }

    private async isDeclared(module: string): Promise<boolean> {
        if (!this.isOwn(module)) return this.isListed(module);
        return (await this.partsOf(module)).length > 0 || this.isFolderModule(this.namesInProject(module));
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
        const entries = await this.readEntries(folderPath, unsaved.length > 0);
        // The editor can have a path in another case than the disk.
        const unsavedNames = unsaved.map(({ uri }) => {
            const [name, ...below] = path.relative(folderPath, uri.fsPath).split(path.sep);
            return [entries.find(([entry]) => sameFsSegment(entry, name))?.[0] ?? name, ...below];
        });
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

    private async readAssets(): Promise<Source[]> {
        const digests = await vscode.workspace.findFiles(ASSETS_DIGESTS, null);
        const texts = await Promise.all(digests.map(({ fsPath }) => readText(fsPath)));
        const own = texts.filter((text) => {
            const versePath = DIGEST_VERSE_PATH.exec(text)?.[1];
            return versePath === undefined || this.isOwn(versePath);
        });
        return own.map(toSource);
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

/** What a Verse file has. Throws when its brackets do not match, as for a file that cannot be read. */
export function toSource(text: string): Source {
    return new Map([...moduleStatements(text)].map(([module, statements]) => [module, toPart(statements)]));
}

function toPart(statements: readonly string[]): ModulePart {
    const others = new Set<string>();
    const aliases = new Map<string, string>();
    for (const statement of statements) {
        const alias = moduleAliasIn(statement);
        const name = DEFINITION.exec(statement)?.[1];
        if (alias) {
            aliases.set(alias.name, alias.path);
        } else if (name !== undefined) {
            others.add(name);
        }
    }
    return { others, aliases };
}

function isBelow(folder: string, file: string): boolean {
    const relative = path.relative(folder, file);
    return !relative.startsWith("..") && !path.isAbsolute(relative);
}

async function readText(fsPath: string): Promise<string> {
    return new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.file(fsPath)));
}
