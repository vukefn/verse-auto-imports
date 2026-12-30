import { LexedLine, LexState, lexVerseLine } from "../utils/verseLexer";

/**
 * Splits text into lines without the carriage return of a CRLF pair, which
 * would put a column derived from `line.length` past the end of the line.
 */
export const LINE_SPLIT = /\r?\n/;

/** What a line contributes at file scope. */
export type LineKind = "code" | "comment" | "blank";

/** How a line reads once the comments opened above it are accounted for. */
export interface LineClassification {
    kind: LineKind;
    /** Whether the line begins inside a `<# ... #>` opened above it. */
    insideBlockComment: boolean;
    /** Whether a `<# ... #>` is still open where the line ends. */
    endsInsideBlockComment: boolean;
    /** Whether the body of a `<#>` comment begins below the line. */
    opensIndentedComment: boolean;
    /** Whether the line is in a block or indented comment opened above it, so that moving it alone would split the comment. */
    continuesCommentAbove: boolean;
    codeWithoutComments: string;
    /** See LexedLine.codeOutsideLiterals. Read a path that counts as imported from this, never from string text. */
    codeOutsideLiterals: string;
    /** The line with comments and literal contents as spaces. The only code text here whose offsets are raw columns. */
    masked: string;
}

/**
 * Lexes a line, reading one that ends inside a literal again as plain code. A
 * `#` then opens a comment wherever it is, so a `using` in a trailing comment
 * is missed rather than read as a statement.
 */
function scanLine(line: string, state: LexState): LexedLine {
    const tracked = lexVerseLine(line, state);
    return tracked.endedOpen ? lexVerseLine(line, state, false) : tracked;
}

/** Classifies every line in one pass, because a comment opened above a line decides how the line reads. */
export function classifyLines(lines: string[]): LineClassification[] {
    // openFrames is never carried: scanLine reads a line that leaves one open as plain code.
    const state: LexState = { depth: 0, markerIndent: null, openFrames: [], lineComment: null };

    return lines.map((line) => {
        const scan = scanLine(line, state);
        state.depth = scan.depth;
        state.markerIndent = scan.markerIndent;
        state.lineComment = scan.lineComment;

        const insideBlockComment = scan.depthBefore > 0;
        return {
            kind: kindOf(line, scan),
            insideBlockComment,
            endsInsideBlockComment: scan.depth > 0,
            opensIndentedComment: scan.opensIndentedComment,
            continuesCommentAbove: insideBlockComment || scan.insideIndentedComment,
            codeWithoutComments: scan.codeWithoutComments,
            codeOutsideLiterals: scan.codeOutsideLiterals,
            masked: scan.masked,
        };
    });
}

function kindOf(line: string, scan: LexedLine): LineKind {
    if (line.trim() === "") {
        return scan.depthBefore > 0 ? "comment" : "blank";
    }
    return scan.insideIndentedComment || !scan.hasCode ? "comment" : "code";
}
