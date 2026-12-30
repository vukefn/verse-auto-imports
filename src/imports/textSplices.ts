import * as vscode from "vscode";
import { LineEnding } from "./lineEndings";

/** A rewrite of lines [start, endExclusive) as `newLines`. Equal bounds insert above `start`. */
export interface LineSplice {
    start: number;
    endExclusive: number;
    newLines: string[];
}

/**
 * `text` with every splice applied, or null where two overlap or one reaches
 * outside its lines. The null matters because the rewrite guard compares paths
 * as a set, and so cannot see an import that overlapping splices write twice.
 *
 * A line that no splice touches keeps its own line ending. Insertions at one
 * line keep their given order, and an insertion at the start of a replaced range
 * goes first, as in a WorkspaceEdit.
 */
export function spliceLines(text: string, splices: LineSplice[], eol: LineEnding): string | null {
    const lineStarts = [0];
    for (let i = 0; i < text.length; i++) {
        if (text[i] === "\n") {
            lineStarts.push(i + 1);
        }
    }
    const lineCount = lineStarts.length;
    const raw = (fromLine: number, toLineExclusive: number): string => text.slice(lineStarts[fromLine] ?? text.length, lineStarts[toLineExclusive] ?? text.length);

    const ordered = [...splices].sort((a, b) => a.start - b.start || a.endExclusive - b.endExclusive);

    let out = "";
    let cursor = 0;
    for (const { start, endExclusive, newLines } of ordered) {
        if (start < cursor || endExclusive < start || endExclusive > lineCount) {
            return null;
        }
        out += raw(cursor, start);
        if (start >= lineCount && newLines.length > 0) {
            // The last line has no break after it, so the appended run opens
            // with one. The text ends in a break afterwards only if it did before.
            out += eol + newLines.join(eol) + (text.endsWith("\n") ? eol : "");
        } else {
            out += newLines.map((line) => line + eol).join("");
        }
        cursor = endExclusive;
    }
    return out + raw(cursor, lineCount);
}

/** A replacement of characters [start, end) with `newText`, in UTF-16 units as VS Code positions count. */
export interface TextSplice {
    start: number;
    end: number;
    newText: string;
}

/**
 * The one line-aligned edit that turns `before` into `after`, or null when the
 * two are equal.
 *
 * It compares characters and not lines, because a line diff invents a newline at
 * the end of a document without one, and does not see a change of line endings
 * alone. Each bound is a line start or the end of the text, so that the range
 * never splits a CRLF pair.
 */
export function minimalSplice(before: string, after: string): TextSplice | null {
    if (before === after) {
        return null;
    }

    const sharedMax = Math.min(before.length, after.length);
    let shared = 0;
    while (shared < sharedMax && before[shared] === after[shared]) {
        shared++;
    }
    const start = shared === 0 ? 0 : before.lastIndexOf("\n", shared - 1) + 1;

    // Bounded by `start`, so that prefix and suffix never claim one character twice.
    const suffixMax = sharedMax - start;
    let suffix = 0;
    while (suffix < suffixMax && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) {
        suffix++;
    }
    let end = before.length - suffix;
    if (end > start && end < before.length && before[end - 1] !== "\n") {
        const lineBreak = before.indexOf("\n", end);
        end = lineBreak === -1 ? before.length : lineBreak + 1;
    }

    return { start, end, newText: after.slice(start, after.length - (before.length - end)) };
}

/** The position of `offset` in `text`. Not read from the document, which can differ from `text` by now. */
export function positionAt(text: string, offset: number): vscode.Position {
    const before = text.slice(0, offset);
    return new vscode.Position(before.split("\n").length - 1, offset - (before.lastIndexOf("\n") + 1));
}
