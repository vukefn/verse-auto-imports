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

/** A definition of Epic's own digests, which every project compiles against. */
const NAME_IN_EVERY_PROJECT = "vector3";

/**
 * The requests that the server has not answered, by name. A request cannot be
 * cancelled, so a later pass waits for the open one and does not add a second.
 */
const openRequests = new Map<string, Promise<string[]>>();

let answerCount = 0;

/**
 * Finds the definitions of a name with Epic's language server, and the folders
 * of that name, which are modules too. One instance serves one pass over a
 * document's diagnostics, and asks for each name once.
 */
export class SymbolLookup {
    private readonly owners = new Map<string, Promise<string[] | undefined>>();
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
    ownersOf(name: string): Promise<string[] | undefined> {
        return askOnce(this.owners, name, async () => {
            const owners = await withinLimit(requestOwners(name), this.limitMs, `the owners of ${name}`);
            this.hasListed ||= !!owners?.length;
            return owners;
        });
    }

    /** The modules that define an extension method `name`, with the results of `ownersOf`. A method of a class is not one. */
    extensionOwnersOf(name: string): Promise<string[] | undefined> {
        return this.ownersOf(`operator'.${name}'`);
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

function requestOwners(name: string): Promise<string[]> {
    const open = openRequests.get(name);
    if (open) {
        return open;
    }
    const request = fetchOwners(name).finally(() => openRequests.delete(name));
    openRequests.set(name, request);
    return request;
}

async function fetchOwners(name: string): Promise<string[]> {
    const symbols = await vscode.commands.executeCommand<vscode.SymbolInformation[] | undefined>("vscode.executeWorkspaceSymbolProvider", name);
    answerCount++;
    const owners = new Set<string>();
    for (const symbol of symbols ?? []) {
        // The server names a definition with its scope, e.g. `(/vukefn@fortnite.com/MyGame/ShopUI:)shop_panel`.
        const path = definitionPath(symbol.name);
        if (path !== null && nameInPath(path) === name) {
            owners.add(path.slice(0, -name.length - 1));
        }
    }
    return [...owners];
}
