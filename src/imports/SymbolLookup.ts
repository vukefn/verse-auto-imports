import * as path from "path";
import * as vscode from "vscode";
import { logger } from "../utils";
import { definitionPath, nameInPath } from "./importPaths";

/**
 * How long a lookup waits while the server gives no answer at all. The server
 * takes the requests one by one, so a common name in front of the others delays
 * them all, and a period in which any answer came does not count.
 */
export const LOOKUP_LIMIT_MS = 1000;

interface Definition {
    /** The Verse path of the scope around it. */
    owner: string;
    isModule: boolean;
}

/** A definition of Epic's own digests, which every project compiles against. */
const NAME_IN_EVERY_PROJECT = "vector3";

/**
 * The requests that the server has not answered, by name. A request cannot be
 * cancelled, so a later pass waits for the open one and does not add a second.
 */
const openRequests = new Map<string, Promise<Definition[]>>();

let answerCount = 0;

/**
 * Finds the definitions of a name with Epic's language server, and the folders
 * of that name, which are modules too. One instance serves one pass over a
 * document's diagnostics, and asks for each name once.
 */
export class SymbolLookup {
    private readonly definitions = new Map<string, Promise<Definition[] | undefined>>();
    private readonly folders = new Map<string, Promise<string[] | undefined>>();
    private hasListed = false;

    /** `limitMs` is how long each lookup waits while the server gives no answer at all. */
    constructor(private readonly limitMs = LOOKUP_LIMIT_MS) {}

    /**
     * The Verse paths of the scopes that define exactly `name`, without
     * duplicates. A folder module is no symbol, so the server never lists one.
     *
     * Undefined when no answer came in time or the request failed. Empty when
     * nothing defines the name, or Epic's extension does not run.
     */
    async ownersOf(name: string): Promise<string[] | undefined> {
        const definitions = await this.definitionsOf(name);
        return definitions && [...new Set(definitions.map(({ owner }) => owner))];
    }

    /**
     * The modules that define an extension method `name`. Undefined and empty mean
     * the same as for `ownersOf`. A class or interface can define one too, but no
     * import reaches it there.
     */
    async extensionOwnersOf(name: string): Promise<string[] | undefined> {
        const owners = await this.ownersOf(`operator'.${name}'`);
        const areModules = await Promise.all((owners ?? []).map((owner) => this.canBeModule(owner)));
        return owners?.filter((_, index) => areModules[index]);
    }

    /** False only when the server lists `versePath` as another definition, because it lists no folder module. */
    private async canBeModule(versePath: string): Promise<boolean> {
        const name = nameInPath(versePath);
        const definitions = (await this.definitionsOf(name))?.filter(({ owner }) => `${owner}/${name}` === versePath) ?? [];
        return definitions.length === 0 || definitions.some(({ isModule }) => isModule);
    }

    private definitionsOf(name: string): Promise<Definition[] | undefined> {
        return askOnce(this.definitions, name, async () => {
            const definitions = await withinLimit(requestDefinitions(name), this.limitMs, `the definitions of ${name}`);
            this.hasListed ||= !!definitions?.length;
            return definitions;
        });
    }

    /**
     * Whether the server lists definitions at all. While it starts, its empty
     * answer for a name looks the same as the one for a name without definitions.
     */
    async isReady(): Promise<boolean> {
        if (!this.hasListed) await this.ownersOf(NAME_IN_EVERY_PROJECT);
        return this.hasListed;
    }

    /** The workspace folders called `name` that hold Verse files, at any depth. Undefined when the search takes too long. */
    foldersNamed(name: string): Promise<string[] | undefined> {
        return askOnce(this.folders, name, () => withinLimit(findFolders(name), this.limitMs, `the folders called ${name}`));
    }
}

function askOnce<T>(answers: Map<string, Promise<T>>, name: string, ask: () => Promise<T>): Promise<T> {
    let answer = answers.get(name);
    if (!answer) {
        answer = ask();
        answers.set(name, answer);
    }
    return answer;
}

/** The result of `request`, or undefined when it fails or reaches `limitMs`. */
async function withinLimit<T>(request: PromiseLike<T>, limitMs: number, subject: string): Promise<T | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<undefined>((resolve) => {
        const waitForPeriod = (): void => {
            const countAtStart = answerCount;
            timer = setTimeout(() => {
                if (answerCount !== countAtStart) {
                    waitForPeriod();
                    return;
                }
                logger.debug("SymbolLookup", `No answer in ${limitMs} ms for ${subject}`);
                resolve(undefined);
            }, limitMs);
        };
        waitForPeriod();
    });
    try {
        return await Promise.race([request, limit]);
    } catch (error) {
        logger.debug("SymbolLookup", `The lookup of ${subject} failed: ${error}`);
        return undefined;
    } finally {
        clearTimeout(timer);
    }
}

async function findFolders(name: string): Promise<string[]> {
    const files = await vscode.workspace.findFiles(`**/${name}/**/*.verse`);
    return files.flatMap(({ fsPath }) => {
        const names = path.dirname(fsPath).split(path.sep);
        return names.flatMap((folder, index) => (folder === name ? [names.slice(0, index + 1).join(path.sep)] : []));
    });
}

function requestDefinitions(name: string): Promise<Definition[]> {
    const open = openRequests.get(name);
    if (open) {
        return open;
    }
    const request = fetchDefinitions(name).finally(() => openRequests.delete(name));
    openRequests.set(name, request);
    return request;
}

async function fetchDefinitions(name: string): Promise<Definition[]> {
    const symbols = await vscode.commands.executeCommand<vscode.SymbolInformation[] | undefined>("vscode.executeWorkspaceSymbolProvider", name);
    answerCount++;
    return (symbols ?? []).flatMap((symbol) => {
        // The server names a definition with its scope, e.g. `(/vukefn@fortnite.com/MyGame/ShopUI:)shop_panel`.
        const path = definitionPath(symbol.name);
        return path !== null && nameInPath(path) === name ? [{ owner: path.slice(0, -name.length - 1), isModule: symbol.kind === vscode.SymbolKind.Module }] : [];
    });
}
