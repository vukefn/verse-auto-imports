import { scanBraces } from "../utils/verseText";
import { LineClassification, LineKind } from "./lineClassification";

/** Matches code whose last statement is a `using:`, which takes its path from an indented line below. */
export const PAIR_OPENER = /\busing\s*:\s*$/;

/** The first line below `from` that has one of `kinds`, or -1. */
function firstLineBelow(classifications: LineClassification[], from: number, ...kinds: LineKind[]): number {
    for (let line = from + 1; line < classifications.length; line++) {
        if (kinds.includes(classifications[line].kind)) {
            return line;
        }
    }
    return -1;
}

function isIndented(classification: LineClassification): boolean {
    return /^\s/.test(classification.codeWithoutComments);
}

/**
 * The line that holds the path of the `using:` at the end of line `opener`, or
 * -1 where that line opens no such pair.
 *
 * It is the first line of code below, because blank lines and comments do not
 * end an indented block. The caller decides whether its content is a path.
 */
export function indentedPairPathLine(classifications: LineClassification[], opener: number): number {
    if (!PAIR_OPENER.test(classifications[opener]?.codeOutsideLiterals ?? "")) {
        return -1;
    }
    const pathLine = firstLineBelow(classifications, opener, "code");
    return pathLine !== -1 && isIndented(classifications[pathLine]) ? pathLine : -1;
}

/**
 * The next line that belongs to the indented body of the column-0 statement on
 * `opener`, or -1. A statement written at column 0 above that line would cut
 * the body off.
 *
 * An indented comment counts when no indented code follows, because the
 * compiler reads it as part of the body too. Only one line is returned: ask
 * again from there to find the end of the body.
 */
export function indentedBodyLine(classifications: LineClassification[], opener: number): number {
    const codeLine = firstLineBelow(classifications, opener, "code");
    if (codeLine !== -1 && isIndented(classifications[codeLine])) {
        return codeLine;
    }
    const contentLine = firstLineBelow(classifications, opener, "code", "comment");
    return contentLine !== -1 && isIndented(classifications[contentLine]) ? contentLine : -1;
}

/** A brace, with its column in the line text it was read from. */
export interface BracePosition {
    line: number;
    column: number;
}

/**
 * The text of a line that braces are read from. Only a column in `masked` is a
 * raw one, and only `masked` balances the braces of an interpolated string.
 */
type BraceText = "codeOutsideLiterals" | "masked";

/**
 * The outermost `{` that `line` leaves open, or else the one that starts the
 * first line of code below, because a line break before a `{` is whitespace to
 * the parser.
 */
export function braceLeftOpen(classifications: LineClassification[], line: number, text: BraceText): BracePosition | null {
    const code = classifications[line][text];

    let depth = 0;
    let column = -1;
    for (let pos = 0; pos < code.length; pos++) {
        if (code[pos] === "{") {
            if (depth === 0) {
                column = pos;
            }
            depth += 1;
        } else if (code[pos] === "}") {
            // A `}` with no `{` before it on the line closes one opened above.
            depth = Math.max(0, depth - 1);
        }
    }
    if (depth > 0) {
        return { line, column };
    }

    const below = firstLineBelow(classifications, line, "code");
    return below !== -1 && classifications[below][text].trim().startsWith("{") ? { line: below, column: classifications[below][text].indexOf("{") } : null;
}

/** The `}` that closes `open`, read from the same text, or null where the file never closes it. */
export function closingBrace(classifications: LineClassification[], open: BracePosition, text: BraceText): BracePosition | null {
    let depth = 0;
    for (let line = open.line; line < classifications.length; line++) {
        const code = classifications[line][text];
        const scan = scanBraces(code, line === open.line ? open.column : 0, code.length, depth);
        if (scan.closedAt !== -1) {
            // The text of a line in an indented comment still holds its braces.
            return classifications[line].kind === "code" ? { line, column: scan.closedAt } : null;
        }
        depth = scan.depth;
    }
    return null;
}
