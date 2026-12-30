import * as vscode from "vscode";
import { settingsFor } from "../utils";
import { lexVerseLine } from "../utils/verseLexer";

/** Options controlling `ImportFormatter.isModuleImport`'s classification. */
export interface IsModuleImportOptions {
    /**
     * Whether the line sits at file scope or directly inside a module body, and not
     * inside a function body. The method sees only the line, so the caller must
     * know this.
     */
    atFileScope?: boolean;
}

/**
 * Reads and writes `using` statements: their syntax, their paths, their
 * ordering rank, and the grouping the settings ask for.
 */
export class ImportFormatter {
    /**
     * The content of a `using` statement without its trailing comment, trimmed. A
     * comment left on it would swallow the closing brace when the statement is
     * written again.
     */
    static stripTrailingComment(content: string): string {
        const commentStart = ImportFormatter.commentStartIndex(content);
        return commentStart === -1 ? content.trim() : content.slice(0, commentStart).trim();
    }

    /**
     * The trailing comment of a `using` statement, or "" when it has none. A writer
     * rebuilds an import line from its path alone, and must add this again.
     *
     * @param content A `using` statement, or the indented path line of one
     */
    static extractTrailingComment(content: string): string {
        const commentStart = ImportFormatter.commentStartIndex(content);
        return commentStart === -1 ? "" : content.slice(commentStart).trim();
    }

    /**
     * Where the trailing comment of a `using` statement begins, or -1 when it has
     * none. The lexer decides, because a `#` inside a quoted suffix, `Mod'a#b'`, is
     * part of the name. Content with an unterminated literal is kept whole.
     */
    private static commentStartIndex(content: string): number {
        return lexVerseLine(content, { depth: 0, markerIndent: null, openFrames: [], lineComment: null }).commentStart;
    }

    /**
     * Whether a line is a module import, `using { /Verse.org/Simulation }`, and not
     * a local-scope `using{Variable}`, which brings an instance's members into
     * scope.
     *
     * A path with a leading `/` or a `.` in it is a module import. A bare
     * identifier is one only with `options.atFileScope`, because a local-scope
     * `using` is legal only inside a function body.
     *
     * The first statement of the line decides, so a definition after a `;` does not
     * count.
     *
     * @param nextLine The following line, which has the path in the indented style.
     * Without it, `using:` answers `true`. A blank or comment-only one must answer
     * `false`: ImportScanner then keeps the statement where it is, because a
     * rewrite would delete the lines before its path.
     */
    static isModuleImport(line: string, nextLine?: string, options?: IsModuleImportOptions): boolean {
        const trimmed = line.trim();
        if (!trimmed.startsWith("using")) {
            return false;
        }

        const atFileScope = options?.atFileScope ?? false;
        const isModuleImportContent = (content: string): boolean => {
            if (content.startsWith("/")) {
                return true;
            }
            if (content.includes(".")) {
                return true;
            }
            if (atFileScope && /^[A-Za-z_][A-Za-z0-9_]*$/.test(content)) {
                return true;
            }
            return false;
        };

        if (/^using\s*:\s*$/.test(trimmed)) {
            if (nextLine !== undefined) {
                return isModuleImportContent(ImportFormatter.stripTrailingComment(nextLine));
            }
            return true;
        }

        const dotMatch = trimmed.match(ImportFormatter.DOTTED_STATEMENT);
        if (dotMatch) {
            return isModuleImportContent(ImportFormatter.stripTrailingComment(dotMatch[1]));
        }

        const curlyMatch = trimmed.match(/^using\s*\{\s*([^}]+)\s*\}/);
        if (curlyMatch) {
            return isModuleImportContent(ImportFormatter.stripTrailingComment(curlyMatch[1]));
        }

        return false;
    }

    /**
     * A `using` statement for a path, written in the caller's preferred style.
     *
     * @param useDotSyntax `using. /path` when true, `using { /path }` when false
     */
    formatImportStatement(path: string, useDotSyntax: boolean): string {
        return useDotSyntax ? `using. ${path.trim()}` : `using { ${path.trim()} }`;
    }

    /**
     * A dotted `using` statement, capturing its content. isModuleImport and
     * matchImport both read it, so that they agree on where the statement ends.
     *
     * The class has every character of a Verse path outside a quoted suffix, with
     * the qualifier form `(path:)ident`. A suffix, `Economy.Shop'Loc'`, is taken
     * whole: without it the path names a different module. The class must not admit
     * `#`, because matchImport measures the end of the statement before it strips
     * the comment.
     */
    private static readonly DOTTED_STATEMENT = /^using\.\s*((?:[A-Za-z0-9_./@:()-]|'[^']*')*)/;

    /**
     * The `using` statement at the head of a string: its path, and the offset just
     * past it **in the trimmed input**, or null when there is no statement or only
     * a comment in it.
     *
     * The dotted style is tried first, because its trailing comment can hold a
     * braced statement. It has no closing delimiter, so it ends at the first
     * character that its content cannot hold.
     */
    private static matchImport(importStatement: string): { path: string; end: number } | null {
        const trimmed = importStatement.trim();

        const dotMatch = trimmed.match(ImportFormatter.DOTTED_STATEMENT);
        if (dotMatch) {
            const path = ImportFormatter.stripTrailingComment(dotMatch[1]);
            return path ? { path, end: dotMatch[0].length } : null;
        }

        const curlyMatch = trimmed.match(/^using\s*\{\s*([^}]+)\s*\}/);
        if (curlyMatch) {
            const path = ImportFormatter.stripTrailingComment(curlyMatch[1]);
            return path ? { path, end: curlyMatch[0].length } : null;
        }

        return null;
    }

    /**
     * The module path of the `using` statement at the head of a string, without its
     * trailing comment, or null when there is none.
     */
    extractPathFromImport(importStatement: string): string | null {
        return ImportFormatter.matchImport(importStatement)?.path ?? null;
    }

    /**
     * The code written after the statement at the head of a line, or "" when there
     * is none. A writer that rebuilds the line from its path would lose this text,
     * so a line that has it must stay as it is.
     *
     * @param lineCode A line of Verse with its comments already removed.
     */
    textAfterImport(lineCode: string): string {
        const trimmed = lineCode.trim();
        const match = ImportFormatter.matchImport(trimmed);
        return match ? trimmed.slice(match.end).trim() : "";
    }

    /**
     * The `using` statement at offset `at` of `text`: its path, and the offset just
     * past the statement in `text` itself.
     *
     * @param at Must be the offset of the `using` keyword, because matchImport
     * trims its input.
     */
    matchImportAt(text: string, at: number): { path: string; end: number } | null {
        const match = ImportFormatter.matchImport(text.slice(at));
        return match ? { path: match.path, end: at + match.end } : null;
    }

    /**
     * Whether an import comes from a digest source, as the
     * `behavior.digestImportPrefixes` setting lists them.
     *
     * @param importPath A bare path or a whole `using` statement
     */
    isDigestImport(importPath: string): boolean {
        let path = importPath;
        if (importPath.includes("using")) {
            path = this.extractPathFromImport(importPath) || importPath;
        }

        const config = settingsFor();
        const digestPrefixes = config.get<string[]>("behavior.digestImportPrefixes", ["/Verse.org/", "/Fortnite.com/", "/UnrealEngine.com/"]);

        return digestPrefixes.some((prefix) => path.startsWith(prefix));
    }

    /**
     * Whether `path` is relative (bare or dotted), so that its first segment
     * resolves against what the `using` statements above it brought into scope.
     */
    static resolvesAgainstScopeAbove(path: string): boolean {
        return !path.startsWith("/");
    }

    /**
     * Formats `importPaths` as statements, with an empty string where a
     * grouping strategy separates digest imports from local ones.
     *
     * Sorting and grouping act inside each run of consecutive absolute paths.
     * A relative path keeps its place and nothing crosses it: an import above
     * it can provide its first segment, and one moved there can make that
     * segment ambiguous.
     *
     * The sort names its locale, so that every user of a project gets the same
     * order.
     *
     * @param importGrouping `digestFirst` or `localFirst`; any other value
     *   writes the imports ungrouped
     */
    groupAndFormatImports(importPaths: string[], preferDotSyntax: boolean, sortAlphabetically: boolean, importGrouping: string): string[] {
        const isGrouped = importGrouping === "digestFirst" || importGrouping === "localFirst";
        const statements: string[] = [];
        let previousIsDigest: boolean | undefined;
        for (const path of this.arrangeAbsoluteRuns(importPaths, sortAlphabetically, importGrouping)) {
            const isDigest = this.isDigestImport(path);
            if (isGrouped && previousIsDigest !== undefined && isDigest !== previousIsDigest) {
                statements.push("");
            }
            statements.push(this.formatImportStatement(path, preferDotSyntax));
            previousIsDigest = isDigest;
        }
        return statements;
    }

    private arrangeAbsoluteRuns(paths: string[], sortAlphabetically: boolean, importGrouping: string): string[] {
        const arranged: string[] = [];
        let run: string[] = [];
        const flushRun = () => {
            for (const group of this.splitByGrouping(run, importGrouping)) {
                arranged.push(...(sortAlphabetically ? group.sort((a, b) => a.localeCompare(b, "en")) : group));
            }
            run = [];
        };
        for (const path of paths) {
            if (ImportFormatter.resolvesAgainstScopeAbove(path)) {
                flushRun();
                arranged.push(path);
            } else {
                run.push(path);
            }
        }
        flushRun();
        return arranged;
    }

    private splitByGrouping(paths: string[], importGrouping: string): string[][] {
        const digest = paths.filter((path) => this.isDigestImport(path));
        const local = paths.filter((path) => !this.isDigestImport(path));
        switch (importGrouping) {
            case "digestFirst":
                return [digest, local];
            case "localFirst":
                return [local, digest];
            default:
                return [[...paths]];
        }
    }
}
