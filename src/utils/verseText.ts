/**
 * Reads Verse source as text, for the scans that match declarations against it. The
 * lexical rules are in verseLexer.
 *
 * No VS Code dependencies. Import this by its file path, because the utils barrel
 * brings in vscode through the logger.
 */

import { indentOf, LexState, lexVerseLine } from "./verseLexer";

export { indentOf };

/**
 * The text with every comment, `"` string and char literal replaced by spaces, so
 * offsets still address the original. A quoted segment suffix stays.
 *
 * An unterminated literal is masked to the end of its line, because callers would
 * edit a declaration found in it as if it were real.
 */
export function maskCommentsAndStrings(content: string): string {
    const state: LexState = { depth: 0, markerIndent: null, openFrames: [], lineComment: null };
    // Split on "
    // " alone, so that a CRLF line keeps its "\r" and its length.
    return content
        .split("\n")
        .map((line) => {
            const lexed = lexVerseLine(line, state);
            state.depth = lexed.depth;
            state.markerIndent = lexed.markerIndent;
            state.openFrames = lexed.openFrames;
            state.lineComment = lexed.lineComment;
            return lexed.masked;
        })
        .join("\n");
}

/**
 * The brace depth after the half-open range, starting from the depth before it,
 * with the index where that depth first returned to zero or below, or -1.
 *
 * Give it text from the lexer and never raw source, whose comments and strings can
 * hold braces. The depth can still be wrong in two cases:
 *
 * - `maskCommentsAndStrings`, in a file with an unterminated string or
 * interpolation, which does not compile.
 * - `codeOutsideLiterals`, which blanks the `{` of an interpolation and keeps its
 * `}`.
 */
export function scanBraces(searchable: string, start: number, end: number, depth: number): { depth: number; closedAt: number } {
    let braceDepth = depth;
    let closedAt = -1;

    for (let i = start; i < end; i++) {
        const character = searchable[i];
        if (character !== "{" && character !== "}") {
            continue;
        }

        braceDepth += character === "{" ? 1 : -1;

        if (character === "}" && braceDepth <= 0 && closedAt === -1) {
            closedAt = i;
        }
    }

    return { depth: braceDepth, closedAt };
}

/** The depth alone of {@link scanBraces}. */
export function countBraces(searchable: string, start: number, end: number, depth: number): number {
    return scanBraces(searchable, start, end, depth).depth;
}
