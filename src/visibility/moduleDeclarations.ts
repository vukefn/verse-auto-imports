/**
 * Finds explicit `X := module` declarations in Verse source, with the module chain
 * and the place of the access specifier of each. No VS Code dependencies.
 */

import { countBraces, indentOf, maskCommentsAndStrings } from "../utils/verseText";

/**
 * A declaration in each style of a module body: `module:`, `module { }` with the
 * brace on that line or the next, and the dotted `module. Inner := ...`. Group 1 is
 * the name with its quoted suffix, group 2 the whole specifier block.
 *
 * A specifier body excludes `<`, or the `<` of a comparison would run on to the `>`
 * of a later declaration. It can span lines, because a `scoped{...}` list can.
 */
const MODULE_DECLARATION = /\b([A-Za-z_][A-Za-z0-9_]*(?:'[^']*')?)((?:\s*<[^<>]+>)*)\s*:=\s*module\s*[:{.]/g;

/** One entry of a stacked specifier block, spelled as MODULE_DECLARATION's group 2 spells it. */
const SPECIFIER_ENTRY = /<[^>]+>/g;

/**
 * A visibility entry named by a keyword, which is group 1. The match includes the
 * module list of `scoped`.
 */
const VISIBILITY_KEYWORD = /^<\s*(public|protected|private|internal|epic_internal|scoped)\b[^>]*>$/;

/**
 * A bare `<Identifier>`, the form of a named access level, `Name := scoped{...}`.
 * Only the bare form: an entry with arguments is an attribute.
 */
const NAMED_ACCESS_LEVEL = /^<\s*([A-Za-z_][A-Za-z0-9_]*)\s*>$/;

/** A half-open character span in the source text. */
export interface SourceSpan {
    start: number;
    end: number;
}

/** One explicit module declaration, located precisely enough to rewrite. */
export interface ModuleDeclaration {
    /** Declared name with its quoted suffix, which is part of the module's Verse path. */
    name: string;

    /** Enclosing module names in this file, outermost first, ending with this one. */
    chain: string[];

    /** One-based line of the declaration. */
    line: number;

    /** Where a specifier is inserted when the declaration carries none. */
    insertionPoint: number;

    /** The character the declaration head ends at, naming its body style. */
    bodyStyle: ":" | "{" | ".";

    /** Offset just past that character, where the body's own text begins. */
    bodyStart: number;

    /**
     * The access specifier's span and its keyword as written, absent when the
     * declaration carries none. The keyword can be the user's own name for an
     * access level.
     */
    visibility?: SourceSpan & { keyword: string };
}

/**
 * An enclosing module the scan is still inside, and what will close it.
 * `closeDepth` is the brace depth just outside a braced body, and null when
 * indentation closes the body. A declaration on the same `line` is inside it, as in
 * the dotted chain.
 */
interface OpenModule {
    chain: string[];
    indent: number;
    line: number;
    closeDepth: number | null;
}

/**
 * Every explicit module declaration in the text, in source order. Text inside
 * comments and string literals does not count.
 *
 * A braced body ends at its closing brace, whatever the indentation of its members.
 * A colon or dotted body ends at the first later line that is not indented past its
 * declaration.
 */
export function findExplicitModuleDeclarations(content: string): ModuleDeclaration[] {
    const declarations: ModuleDeclaration[] = [];
    const searchable = maskCommentsAndStrings(content);
    const pattern = new RegExp(MODULE_DECLARATION.source, "g");
    const lineStarts = buildLineStarts(content);
    const open: OpenModule[] = [];

    // Brace depth at the declaration being read, counted over the gap since the one
    // before it so that no brace is missed.
    let braceDepth = 0;
    let counted = 0;

    let match: RegExpExecArray | null;
    while ((match = pattern.exec(searchable)) !== null) {
        const [, name, specifierBlock] = match;
        const nameStart = match.index;
        braceDepth = countBraces(searchable, counted, nameStart, braceDepth);
        counted = nameStart;

        const line = lineOf(lineStarts, nameStart);
        const indent = indentOf(content, lineStarts[line - 1]);

        // Closed braced bodies go first, because each one takes every module inside
        // it along, whatever the indentation of those says.
        const closedBrace = outermostClosedBrace(open, braceDepth);
        if (closedBrace !== -1) {
            open.length = closedBrace;
        }

        while (open.length > 0 && closedByIndent(open[open.length - 1], indent, line)) {
            open.pop();
        }

        const chain = open.length > 0 ? [...open[open.length - 1].chain, name] : [name];
        // The depth before the declaration's own `{`, which is counted on the way
        // to the next match.
        const closeDepth = match[0].endsWith("{") ? braceDepth : null;
        open.push({ chain, indent, line, closeDepth });

        const nameEnd = nameStart + name.length;
        const declaration: ModuleDeclaration = {
            name,
            chain,
            line,
            insertionPoint: nameEnd,
            bodyStyle: match[0][match[0].length - 1] as ModuleDeclaration["bodyStyle"],
            bodyStart: nameStart + match[0].length,
        };

        const accessLevel = findAccessLevel(specifierBlock);
        if (accessLevel) {
            const start = nameEnd + accessLevel.index;
            declaration.visibility = {
                start,
                end: start + accessLevel.length,
                keyword: accessLevel.keyword,
            };
        }

        declarations.push(declaration);
    }

    return declarations;
}

/** The body that a statement is directly in: a module's, or the file itself. */
interface Body {
    /** The names of its module in this file, joined with "/". */
    chain: string;
    /** The bracket depth of its statements. */
    depth: number;
    /** The indentation of its declaration, which ends a body without braces. */
    indent: number;
    isBraced: boolean;
    /** The indentation of its last statement, undefined until a line below the declaration has one. */
    memberIndent: number | undefined;
}

/**
 * The statements directly in the file, at `""`, and directly in each explicit
 * module, at its names joined with "/". Each is the full text of a definition with
 * its comments and strings masked. A module with a body is no statement, because
 * its body is an entry of its own.
 *
 * Indentation is read from the raw text, because the compiler counts a comment at
 * the start of a line as the line's first character.
 *
 * @throws When the brackets do not match, because nothing then says where a body
 * ends.
 */
export function moduleStatements(content: string): Map<string, string[]> {
    const searchable = maskCommentsAndStrings(content);
    const declarations = new Map(findExplicitModuleDeclarations(content).map((declaration) => [declaration.bodyStart, declaration]));
    const statements = new Map<string, string[]>([["", []]]);
    const outer: Body[] = [];
    let body: Body = { chain: "", depth: 0, indent: 0, isBraced: true, memberIndent: undefined };
    let depth = 0;
    let start = 0;
    let lineStart = 0;
    // Whether the line is part of the statement above it, such as a class body.
    let isNested = false;

    const pending = (end: number) => searchable.slice(start, end).trim();
    const endStatement = (end: number, next = end) => {
        if (pending(end) !== "") statements.get(body.chain)!.push(pending(end));
        start = next;
    };
    const closeBody = (end: number) => {
        endStatement(end);
        body = outer.pop()!;
        isNested = false;
    };
    const startLine = (indent: number) => {
        while (!body.isBraced && body.depth === depth && indent <= body.indent) closeBody(lineStart);
        if (body.depth !== depth) return;
        // A statement beside the declaration can go on below it.
        body.memberIndent ??= /[:=.]$/.test(pending(lineStart)) ? body.indent : indent;
        isNested = indent > body.memberIndent;
        if (isNested) return;
        endStatement(lineStart);
        body.memberIndent = indent;
    };

    for (const line of searchable.split("\n")) {
        const first = line.trimStart()[0];
        // A brace on a line of its own opens the body of the statement above it.
        if (first !== undefined && first !== "{") startLine(indentOf(content, lineStart));

        for (const { 0: token, index } of line.matchAll(/'[^']*'|[()[\]{}:;.]/g)) {
            const offset = lineStart + index;
            const declaration = declarations.get(offset + 1);
            const isAtBodyDepth = depth === body.depth;
            if ("([{".includes(token)) {
                depth++;
            } else if (")]}".includes(token)) {
                depth--;
                if (depth < 0) throw new Error("A closing bracket has no opening one");
                while (body.depth > depth) {
                    closeBody(offset);
                    start = offset + 1;
                }
            } else if (token === ";" && isAtBodyDepth && !isNested) {
                while (!body.isBraced && body.memberIndent === undefined) closeBody(offset);
                endStatement(offset, offset + 1);
            }

            // The word `module` can stand below the name, but the name is on the first line of its statement.
            if (declaration && isAtBodyDepth && !pending(declaration.insertionPoint).includes("\n")) {
                const chain = body.chain === "" ? declaration.name : `${body.chain}/${declaration.name}`;
                const indent = indentOf(content, content.lastIndexOf("\n", declaration.insertionPoint - 1) + 1);
                outer.push(body);
                body = { chain, depth, indent, isBraced: token === "{", memberIndent: undefined };
                start = offset + 1;
                isNested = false;
                if (!statements.has(chain)) statements.set(chain, []);
            }
        }
        lineStart += line.length + 1;
    }

    if (depth > 0) throw new Error("An opening bracket has no closing one");
    endStatement(searchable.length);
    return statements;
}

/**
 * The entry in a specifier block that carries the access level, its offset inside
 * the block, and its keyword as written.
 *
 * A keyword entry wins over a bare identifier. A bare identifier alone is reported
 * too, because it can be a named access level, and a second access level beside it
 * does not compile.
 */
function findAccessLevel(specifierBlock: string): { index: number; length: number; keyword: string } | undefined {
    let named: { index: number; length: number; keyword: string } | undefined;

    for (const entry of specifierBlock.matchAll(SPECIFIER_ENTRY)) {
        const keyword = entry[0].match(VISIBILITY_KEYWORD);
        if (keyword) {
            return { index: entry.index, length: entry[0].length, keyword: keyword[1] };
        }

        if (!named) {
            const identifier = entry[0].match(NAMED_ACCESS_LEVEL);
            if (identifier) {
                named = { index: entry.index, length: entry[0].length, keyword: identifier[1] };
            }
        }
    }

    return named;
}

/**
 * Index of the outermost open module whose braced body has closed, or -1 when none
 * has. Every module from that index on has closed with it.
 */
function outermostClosedBrace(open: readonly OpenModule[], braceDepth: number): number {
    return open.findIndex((entry) => entry.closeDepth !== null && braceDepth <= entry.closeDepth);
}

/**
 * Whether an open module that indentation delimits ends before a declaration at
 * this indent and line. Always false for a braced body.
 */
function closedByIndent(open: OpenModule, indent: number, line: number): boolean {
    return open.closeDepth === null && open.line !== line && indent <= open.indent;
}

function buildLineStarts(content: string): number[] {
    const starts = [0];
    for (let i = 0; i < content.length; i++) {
        if (content[i] === "\n") {
            starts.push(i + 1);
        }
    }
    return starts;
}

function lineOf(lineStarts: readonly number[], offset: number): number {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (lineStarts[mid] <= offset) {
            low = mid;
        } else {
            high = mid - 1;
        }
    }
    return low + 1;
}
