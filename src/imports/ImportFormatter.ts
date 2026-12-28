import * as vscode from "vscode";
import { settingsFor } from "../utils";
import { lexVerseLine } from "../utils/verseLexer";

/** Options controlling `ImportFormatter.isModuleImport`'s classification. */
export interface IsModuleImportOptions {
    /**
     * Whether the line being checked sits at file scope (column 0 of a
     * `.verse` file, or directly inside a module-definition body) rather than
     * inside a function body. The static method only sees a trimmed line, so
     * it cannot determine this itself — the caller must attest to the
     * position.
     */
    atFileScope?: boolean;
}

/**
 * Reads and writes `using` statements: their syntax, their paths, their
 * ordering rank, and the grouping the settings ask for.
 */
export class ImportFormatter {
    /**
     * The content of a `using` statement with any trailing comment removed,
     * trimmed.
     *
     * A comment left on the content is re-emitted inside the braces -
     * `using { /X # note }`, where it swallows the closing brace and the
     * statement no longer parses. The captures that produce the content reach
     * past the statement: the braced capture stops only at its `}`, and the
     * dotted and indented forms read to end of line. So the comment arrives
     * here still attached, and this is where it comes off.
     */
    static stripTrailingComment(content: string): string {
        const commentStart = ImportFormatter.commentStartIndex(content);
        return commentStart === -1 ? content.trim() : content.slice(0, commentStart).trim();
    }

    /**
     * The trailing Verse comment of a `using` statement, or "" when it has none.
     *
     * The inverse of stripTrailingComment, splitting at the same point so the
     * two halves always recompose the original. A writer rebuilds an import
     * line from its path alone, which discards everything after that split;
     * this is what it needs to put back so the annotation survives.
     *
     * @param content A `using` statement, or the indented path line of one
     */
    static extractTrailingComment(content: string): string {
        const commentStart = ImportFormatter.commentStartIndex(content);
        return commentStart === -1 ? "" : content.slice(commentStart).trim();
    }

    /**
     * Where the trailing comment of a `using` statement begins, or -1 when it
     * has none. One home for the rule, so the two halves of the split cannot
     * drift apart.
     *
     * Which `#` opens a comment is the lexer's question, not one to re-decide
     * here: `IsIdentifierQuotable` (VerseGrammar.h:377) admits a bare `#` inside
     * a quoted segment suffix, so `Mod'a#b'` is one identifier and splitting at
     * that `#` yields a different module plus an unterminated suffix left
     * behind as a comment.
     *
     * Content that ends inside an unterminated literal reports no comment, and
     * so is kept whole rather than split at a `#` the lexer never resolved.
     */
    private static commentStartIndex(content: string): number {
        return lexVerseLine(content, { depth: 0, markerIndent: null, openFrames: [], lineComment: null }).commentStart;
    }

    /**
     * Whether a line is a module import rather than a local-scope `using`.
     *
     * `using` has two meanings in Verse:
     * - Module import: `using { /Verse.org/Simulation }`, `using { game_systems.inventory }`
     * - Local-scope using: `using{Variable}` — brings an instance's members into scope
     *
     * Either meaning can be written in any of the three equivalent styles:
     * braced `using { /Path }`, dotted `using. /Path`, or indented `using:`
     * with the path on the next line. So the two are separated by content, and
     * at file scope by position as well:
     *
     * - Default (`options.atFileScope` absent or `false`): content only. A
     *   path (leading `/`) or a dot-notation reference (containing `.`) is a
     *   module import; a bare identifier is a local-scope using. This is the
     *   mode for callers that see a matched line in isolation and cannot
     *   attest to where it sits in the file.
     * - `options.atFileScope: true`: a bare identifier is a module import too
     *   (a same-directory folder-module import, `using { Features }`). Module
     *   `using` is legal at file level or module-definition body level, while
     *   local-scope `using{instance}` is legal only inside a function body, so
     *   at file scope a bare `using { X }` can only be the former. Pass this
     *   only when you know the line is not inside a function body.
     *
     * The dotted and braced styles answer from the statement at the head of the
     * line rather than from the whole of it, since a line may write more than
     * one and a definition after a `;` belongs to none of the `using` before
     * it. The dotted form reads matchImport's DOTTED_STATEMENT to do that: its
     * content is what ends it, and a second copy of that pattern is a second
     * opinion about where it ended. The indented style is the exception and
     * classifies from the whole of nextLine.
     *
     * @param nextLine The following line, which carries the content for the
     *   indented style. When it is not given and the line is `using:`, this
     *   conservatively returns `true`.
     *
     *   A `nextLine` that is given and carries no path must answer `false`,
     *   blank and comment-only lines included. ImportScanner's loop gate reads
     *   that answer to route a `using:` whose path sits further down onto its
     *   pinned branch; answering `true` there makes the pair rewritable, and a
     *   writer rebuilding that span from one path deletes the lines the author
     *   wrote inside it.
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

        // Indented style: the content is on the next line.
        if (/^using\s*:\s*$/.test(trimmed)) {
            if (nextLine !== undefined) {
                return isModuleImportContent(ImportFormatter.stripTrailingComment(nextLine));
            }
            return true;
        }

        // Dotted style.
        const dotMatch = trimmed.match(ImportFormatter.DOTTED_STATEMENT);
        if (dotMatch) {
            return isModuleImportContent(ImportFormatter.stripTrailingComment(dotMatch[1]));
        }

        // Braced style.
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
     * A dotted `using` statement, capturing its content.
     *
     * Matched by isModuleImport as well as matchImport, so the classifier and
     * the reader cannot disagree about how much of a line the statement
     * occupies. Widening the class widens both.
     *
     * The class covers every character Verse's path production admits outside a
     * quoted suffix - a label may hold `.` and `-`, `@` introduces the account,
     * `/` separates segments, and `(`, `)` and `:` are the qualifier form
     * `(path:)ident` - together with the bare identifier and the dot-notation
     * reference a `using` may name instead of a path.
     *
     * A quoted segment suffix, `Economy.Shop'Loc'`, is consumed whole by the
     * alternative rather than by the class, because a suffix admits characters
     * no identifier may hold and the capture therefore cannot stop at the `'`.
     * Stopping there would report `Economy.Shop`, a different module that
     * exists, and a writer asked for that module would then believe the file
     * already imports it. An unbalanced `'` matches neither branch, so the
     * capture ends before it and the remainder pins the line.
     *
     * matchImport strips the trailing comment from the capture but measures
     * `end` on the unstripped text, so anything this class admits that the
     * strip then removes leaves the path and the leftover disagreeing about
     * where the statement ended. The class keeps `#` out for that reason. The
     * quoted alternative admits it and must: a bare `#` inside a suffix is
     * identifier text, and the strip leaves it alone, so the two still measure
     * the same characters.
     */
    private static readonly DOTTED_STATEMENT = /^using\.\s*((?:[A-Za-z0-9_./@:()-]|'[^']*')*)/;

    /**
     * The `using` statement written at the head of a string: its path, and how
     * much of the string it occupies.
     *
     * Anchored on the trimmed statement, and dotted before braced, following
     * isModuleImport. Unanchored, the braced pattern is free to match inside
     * the trailing comment of a dotted statement and win the path -
     * `using. Economy.Shop # was using { Inventory }` read as `Inventory`,
     * because the comment is only stripped afterwards, from that capture.
     *
     * One home for the two patterns, so a caller asking where the statement
     * ends cannot answer it from a looser second copy that, on the same input,
     * disagrees about which statement was read.
     *
     * The dotted style closes with nothing, so its own content is what ends it:
     * the capture stops at the first character a dotted content cannot hold,
     * which is how Verse itself lexes a path - `/a/b-c` is the path `/a/b`, then
     * `-`, then `c`. Reading to end of line instead captures a statement written
     * after a `;` into the path, which is then re-emitted inside the braces. See
     * DOTTED_STATEMENT for what a dotted content may hold, and why ending the
     * capture early is not the safe direction it looks.
     *
     * @returns The path and the offset just past the statement **in the
     *   trimmed input**, or null when there is no statement (including one
     *   whose content is nothing but a comment)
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
     * The module path of the `using` statement at the head of a string, or null
     * when there is none - including a statement whose content is nothing but a
     * comment.
     *
     * The trailing comment is stripped, so the path never carries trivia that
     * would corrupt the statement when it is re-emitted.
     */
    extractPathFromImport(importStatement: string): string | null {
        return ImportFormatter.matchImport(importStatement)?.path ?? null;
    }

    /**
     * The code written after the statement at the head of a line, or "" when
     * the statement is the whole of it.
     *
     * A writer rebuilds an import line from its path, so whatever this reports
     * is text that rebuild would lose. Asking it this way rather than searching
     * the line for the `;` that separates two statements is what keeps a
     * separator apart from a `;` that is only a character - one inside the
     * braces, or in a path, is part of the statement and leaves nothing over,
     * and one inside a string literal cannot arise without leftover text around
     * it. So no depth or string tracking is needed, which nothing in this file
     * does.
     *
     * Both styles can answer. The braced one ends at its `}`; the dotted one has
     * no closing delimiter, so it ends where its content stops being content -
     * see matchImport. Content this cannot lex, such as an unbalanced `'`, ends
     * the statement early and reports the rest as leftover, which pins the line
     * rather than rewriting it from a path that was never the whole of it.
     *
     * @param lineCode A line of Verse with its comments already removed. A
     *   trailing comment left on it reads as code written after the statement.
     */
    textAfterImport(lineCode: string): string {
        const trimmed = lineCode.trim();
        const match = ImportFormatter.matchImport(trimmed);
        return match ? trimmed.slice(match.end).trim() : "";
    }

    /**
     * The `using` statement starting at offset `at` of `text`: its path, and
     * the offset just past the statement in `text` itself.
     *
     * @param at Must index the statement's own `using`. matchImport trims its
     *   input, so a slice beginning anywhere before the keyword would shift
     *   every offset it reports; starting on the keyword makes the trim a
     *   no-op and `at + end` an offset into `text`.
     */
    matchImportAt(text: string, at: number): { path: string; end: number } | null {
        const match = ImportFormatter.matchImport(text.slice(at));
        return match ? { path: match.path, end: at + match.end } : null;
    }

    /**
     * Whether an import comes from a digest source, which the
     * `behavior.digestImportPrefixes` setting defines and defaults to
     * Verse.org, Fortnite.com and UnrealEngine.com.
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
    resolvesAgainstScopeAbove(path: string): boolean {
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
            if (this.resolvesAgainstScopeAbove(path)) {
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
