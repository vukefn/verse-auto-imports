import { DiagnosticPosition, DiagnosticPositionsByPath } from "../types";
import { ImportFormatter } from "./ImportFormatter";
import { ScannedImport, scanModuleImports } from "./ImportScanner";
import { classifyLines, LINE_SPLIT, LineClassification } from "./lineClassification";
import { RebuildOptions } from "./RebuildOptions";
import { braceLeftOpen, closingBrace, indentedBodyLine, indentedPairPathLine } from "./statementSpans";
import { LineSplice } from "./textSplices";

/** A document as the placement rules read it. */
export interface PlacementText {
    lines: string[];
    classifications: LineClassification[];
    /** The end, exclusive, of the file header. No import is written above it. */
    headerEnd: number;
    imports: ScannedImport[];
}

export function readPlacementText(text: string): PlacementText {
    const lines = text.split(LINE_SPLIT);
    const classifications = classifyLines(lines);
    return { lines, classifications, headerEnd: headerLineCount(classifications), imports: scanModuleImports(lines) };
}

/**
 * The number of comment and blank lines that the file opens with, such as a
 * licence, or 0 when they hold no comment.
 *
 * A comment directly above a first import counts as header too. The two look the
 * same, and the other reading would let a sort carry a licence into the block.
 */
export function headerLineCount(classifications: LineClassification[]): number {
    const firstCode = classifications.findIndex(({ kind }) => kind === "code");
    let end = firstCode === -1 ? classifications.length : firstCode;

    // An unclosed `<#` runs to the end of the file, and an import below it would
    // be comment text. Only the lines above its opener are header.
    if (firstCode === -1) {
        while (end > 0 && classifications[end - 1].endsInsideBlockComment) {
            end--;
        }
    }

    return classifications.slice(0, end).some(({ kind }) => kind === "comment") ? end : 0;
}

/**
 * The first line of the comment written directly above `imp`, which moves with
 * it, or the import's own first line when it has none. A blank line and the end
 * of the header both end that comment.
 */
export function attachedCommentStart(imp: ScannedImport, { classifications, headerEnd }: PlacementText): number {
    let start = imp.startLine;
    while (start > headerEnd && classifications[start - 1].kind === "comment") {
        start--;
    }
    // A move of the later lines of a comment without its opener would split it.
    while (start < imp.startLine && classifications[start].continuesCommentAbove) {
        start++;
    }
    return start;
}

/**
 * The last line that an import owns: the path of a pair, a comment that it
 * opens, and the body of a definition on its line included. A statement written
 * at column 0 above that line would cut the span in two.
 *
 * Each rule can extend a span that another one then extends again. The pair and
 * brace rules go first, because only the opener line has the `using:` or the
 * `{`, and another rule would step past it.
 */
function importSpanEnd(imp: ScannedImport, classifications: LineClassification[]): number {
    let end = imp.endLine;
    for (;;) {
        const pathLine = indentedPairPathLine(classifications, end);
        if (pathLine > end) {
            end = pathLine;
            continue;
        }
        const open = braceLeftOpen(classifications, end, "masked");
        const close = open && closingBrace(classifications, open, "masked");
        if (close) {
            end = close.line;
            continue;
        }
        if (classifications[end + 1]?.continuesCommentAbove) {
            end++;
            continue;
        }
        const bodyLine = indentedBodyLine(classifications, end);
        if (bodyLine > end) {
            end = bodyLine;
            continue;
        }
        return end;
    }
}

/**
 * The line directly below the lowest of `imports`, or -1 when none has a
 * writable line below it. An import that an unclosed `<#` follows to the end of
 * the file has none, because a statement there would be comment text.
 */
export function lineBelowImports(imports: ScannedImport[], { classifications }: PlacementText): number {
    const spanEnds = imports.map((imp) => importSpanEnd(imp, classifications)).filter((end) => end < classifications.length - 1 || !classifications[end].endsInsideBlockComment);
    return Math.max(-1, ...spanEnds.map((end) => end + 1));
}

/**
 * Whether a diagnostic at `position` is about `imp`, which means that the
 * compiler could not resolve it. A position outside the measured columns is
 * about another statement on the same line.
 */
function isInImport(imp: ScannedImport, { line, character }: DiagnosticPosition): boolean {
    if (line < imp.startLine || line > imp.endLine) {
        return false;
    }
    if (imp.columns) {
        return character >= imp.columns.start && character < imp.columns.end;
    }
    if (!imp.spanColumns) {
        return true;
    }
    if (line === imp.startLine) {
        return character >= imp.spanColumns.start;
    }
    return line !== imp.endLine || character < imp.spanColumns.end;
}

/** The highest of `imports` that a diagnostic asking for `path` was reported on. An import of `path` must go above it. */
export function highestDiagnosed(imports: ScannedImport[], path: string, diagnosticPositionsByPath: DiagnosticPositionsByPath): ScannedImport | undefined {
    const positions = diagnosticPositionsByPath.get(path) ?? [];
    return imports.filter((imp) => positions.some((position) => isInImport(imp, position))).sort((a, b) => a.startLine - b.startLine)[0];
}

/**
 * Whether two imports may change places. Only two absolute ones may, because a
 * relative path depends on which imports are above it. An import never
 * constrains a copy of itself.
 */
export function mayCross(a: string, b: string): boolean {
    return a === b || !(ImportFormatter.resolvesAgainstScopeAbove(a) || ImportFormatter.resolvesAgainstScopeAbove(b));
}

/**
 * `paths` trimmed, without blanks, duplicates and the paths of `imports`.
 * Absolute paths come first, because a new relative one can need a new absolute
 * one above it.
 */
export function newPaths(paths: string[], imports: ScannedImport[]): string[] {
    const importedPaths = new Set(imports.map((imp) => imp.path));
    const unique = [...new Set(paths.map((path) => path.trim()))].filter((path) => path.length > 0 && !importedPaths.has(path));
    return [...unique.filter((path) => !ImportFormatter.resolvesAgainstScopeAbove(path)), ...unique.filter((path) => ImportFormatter.resolvesAgainstScopeAbove(path))];
}

/** New paths to write between the existing lines, keyed on the line that they go above. */
export type PathsByLine = Map<number, string[]>;

export function addPathAbove(pathsByLine: PathsByLine, line: number, path: string): void {
    pathsByLine.set(line, [...(pathsByLine.get(line) ?? []), path]);
}

/** The splices that write `pathsByLine`. Ungrouped, because the blank line between two groups would read as a gap in the code around them. */
export function insertionSplices(formatter: ImportFormatter, pathsByLine: PathsByLine, { preferDotSyntax, sortAlphabetically }: RebuildOptions): LineSplice[] {
    return [...pathsByLine].map(([line, paths]) => ({
        start: line,
        endExclusive: line,
        newLines: formatter.groupAndFormatImports(paths, preferDotSyntax, sortAlphabetically, "none"),
    }));
}
