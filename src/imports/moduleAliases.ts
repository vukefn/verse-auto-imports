import { splitOutsideQuotes } from "./importPaths";
import { classifyLines } from "./lineClassification";

/**
 * One `Name := import(/Path)` statement. The compiler accepts only an absolute
 * path as the argument and no dotted name on the left. `import[...]` is read
 * too, because a missed alias costs more than one that the compiler rejects.
 */
const MODULE_ALIAS_STATEMENT =
    /^(?:\([^()]*:\)\s*)?([A-Za-z_][A-Za-z0-9_]*(?:'[^']*')?)(?:\s*<[^<>]+>)*\s*:=\s*import\s*(?:\(\s*(\/(?:[^\s()[\]']|'[^']*')*)\s*\)|\[\s*(\/(?:[^\s()[\]']|'[^']*')*)\s*\])$/;

/** The module alias that a statement without comments declares, with the path as written. */
export function moduleAliasIn(statement: string): { name: string; path: string } | undefined {
    const match = statement.trim().match(MODULE_ALIAS_STATEMENT);
    return match ? { name: match[1], path: match[2] ?? match[3] } : undefined;
}

/**
 * The module aliases that the file declares at column 0, from name to path.
 *
 * An alias is not an import: a file that aliases `/A/B` still needs
 * `using { /A/B }` for the members of that module. Aliases from other files of
 * the same module are in scope too, but are not listed here.
 */
export function scanModuleAliases(lines: string[]): Map<string, string> {
    const aliases = new Map<string, string>();

    classifyLines(lines).forEach(({ kind, codeOutsideLiterals }, i) => {
        // Indentation comes from the raw line: a comment removed from the start
        // of the code leaves the space after it.
        if (kind !== "code" || /^\s/.test(lines[i])) {
            return;
        }
        for (const { text: statement } of splitOutsideQuotes(codeOutsideLiterals, ";")) {
            const alias = moduleAliasIn(statement);
            if (alias) {
                aliases.set(alias.name, alias.path);
            }
        }
    });

    return aliases;
}

/** Whether the first name of a `using` path is one of the file's module aliases. */
export function rootsAtModuleAlias(path: string, aliases: ReadonlyMap<string, string>): boolean {
    return !path.startsWith("/") && aliases.has(path.split(".")[0].trim());
}
