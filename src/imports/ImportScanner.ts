import { ImportFormatter } from "./ImportFormatter";
import { classifyLines, LineClassification } from "./lineClassification";
import { rootsAtModuleAlias, scanModuleAliases } from "./moduleAliases";
import { indentedPairPathLine, PAIR_OPENER } from "./statementSpans";
import { bracedUsingSpan, BracedUsingSpan, ColumnSpan, columnsOfPaths, SpanColumns, usingPathsIn } from "./usingStatements";

const formatter = new ImportFormatter();

/** A module import found in a document, with the line span it occupies. */
export interface ScannedImport {
    /** The module path, e.g. "/Verse.org/Simulation" or "Gadgets.Tools". */
    path: string;
    startLine: number;
    /** The last line of the statement, inclusive: the path line of an indented pair, the `}` line of a braced clause. */
    endLine: number;
    /**
     * Whether the statement's text opens a `<#` or `<#>` comment over the lines
     * below it. Moving or rebuilding it would change which lines are comment.
     */
    anchorsCommentBelow: boolean;
    /**
     * Whether the span holds text that a rebuild from `path` would delete, such
     * as a second statement after a `;`. The import still counts as present.
     */
    rebuildLosesText: boolean;
    /**
     * The comment after the statement, or "". It is on the path line of an
     * indented pair. A writer that rebuilds the line from `path` must write it
     * back.
     */
    trailingComment: string;
    /**
     * The statement's own span on a line that it shares with other code. Absent
     * where it owns its lines, spans several (see `spanColumns`), or could not
     * be measured.
     */
    columns?: ColumnSpan;
    /** The ends of a statement on several lines, from its `using` to its path or `}`. Absent where they could not be measured. */
    spanColumns?: SpanColumns;
}

/** A document as the scan reads it. */
interface ScannedText {
    lines: string[];
    classifications: LineClassification[];
}

/** The path of an indented pair and the line that holds it. */
interface PairPath {
    path: string;
    pathLine: number;
}

/**
 * The module imports of a document, in written order. Every operation on
 * imports reads them from here, so that all agree on what an import is.
 *
 * Only a `using` at column 0 counts, because an indented one belongs to a
 * module or function body. For the same reason a bare `using { Features }` is a
 * module import here: a local-scope `using` is legal only in a function body.
 */
export function scanModuleImports(lines: string[]): ScannedImport[] {
    const text: ScannedText = { lines, classifications: classifyLines(lines) };
    const imports: ScannedImport[] = [];

    let line = 0;
    while (line < lines.length) {
        if (text.classifications[line].insideBlockComment || !/^\S/.test(lines[line])) {
            line += 1;
            continue;
        }
        const read = importsFrom(text, line);
        imports.push(...read.imports);
        line = read.nextLine;
    }

    return imports;
}

/** The imports whose statements start on `line`, and the line where the scan goes on. */
function importsFrom(text: ScannedText, line: number): { imports: ScannedImport[]; nextLine: number } {
    const { lines, classifications } = text;
    const startsWithImport = ImportFormatter.isModuleImport(lines[line], lines[line + 1], { atFileScope: true });

    if (startsWithImport && /^using\s*:\s*$/.test(lines[line])) {
        const pair = pairPathBelow(text, line, true);
        return pair ? { imports: [pairImport(text, line, pair, false)], nextLine: pair.pathLine + 1 } : { imports: [], nextLine: line + 1 };
    }

    const opensPair = PAIR_OPENER.test(classifications[line].codeOutsideLiterals);
    const pair = opensPair ? pairPathBelow(text, line, !startsWithImport) : null;
    if (pair) {
        return { imports: [...sharedLineImports(text, line), pairImport(text, line, pair, true)], nextLine: pair.pathLine + 1 };
    }

    const braced = bracedUsingSpan(classifications, line);
    if (braced) {
        // The scan goes on at the closing line, which can hold another statement after its `}`.
        return { imports: [...sharedLineImports(text, line), ...bracedImports(text, line, braced)], nextLine: braced.endLine };
    }

    const isSingleStatement = startsWithImport && !opensPair && usingPathsIn(classifications[line].codeOutsideLiterals).length <= 1;
    return { imports: isSingleStatement ? singleImport(text, line) : sharedLineImports(text, line), nextLine: line + 1 };
}

/**
 * The path of the pair that the `using:` at the end of `opener` opens, or null
 * where it opens none or a comment opened inside the pair hides the path.
 *
 * @param mustBeModulePath Whether to refuse content that isModuleImport does
 *   not know, such as `Foo'Loc'`. False only for a line that starts with a
 *   complete `using`: that import's own entry ends on the opener line, so
 *   without this one no entry covers the path line.
 */
function pairPathBelow({ lines, classifications }: ScannedText, opener: number, mustBeModulePath: boolean): PairPath | null {
    const pathLine = indentedPairPathLine(classifications, opener);
    if (pathLine === -1 || classifications[pathLine].continuesCommentAbove) {
        return null;
    }
    if (mustBeModulePath && !ImportFormatter.isModuleImport("using:", lines[pathLine], { atFileScope: true })) {
        return null;
    }
    const path = ImportFormatter.stripTrailingComment(lines[pathLine]);
    return path ? { path, pathLine } : null;
}

function pairImport(text: ScannedText, opener: number, pair: PairPath, rebuildLosesText: boolean): ScannedImport {
    return {
        path: pair.path,
        startLine: opener,
        endLine: pair.pathLine,
        anchorsCommentBelow: opensCommentBelow(text, opener, pair.pathLine),
        rebuildLosesText,
        trailingComment: ImportFormatter.extractTrailingComment(text.lines[pair.pathLine]),
        spanColumns: pairSpanColumns(text, opener, pair),
    };
}

/** The raw columns of a pair, or undefined where a comment inside a token makes `masked` read another one. */
function pairSpanColumns({ classifications }: ScannedText, opener: number, { path, pathLine }: PairPath): SpanColumns | undefined {
    const start = classifications[opener].masked.search(PAIR_OPENER);
    const pathCode = classifications[pathLine].masked.trimEnd();
    return start !== -1 && pathCode.trimStart() === path ? { start, end: pathCode.length } : undefined;
}

/** Every path of a braced clause. A rebuild would lose the lines inside its braces. */
function bracedImports(text: ScannedText, opener: number, { paths, endLine, columns }: BracedUsingSpan): ScannedImport[] {
    return paths.map((path) => ({
        path,
        startLine: opener,
        endLine,
        anchorsCommentBelow: opensCommentBelow(text, opener, endLine),
        rebuildLosesText: true,
        trailingComment: ImportFormatter.extractTrailingComment(text.lines[opener].trim()),
        spanColumns: columns,
    }));
}

/** Every complete `using` on a line that holds other statements too. A rebuild of any of them would lose the others. */
function sharedLineImports(text: ScannedText, line: number): ScannedImport[] {
    const paths = usingPathsIn(text.classifications[line].codeOutsideLiterals);
    const columns = columnsOfPaths(paths, text.classifications[line]);
    return paths.map((path, index) => lineImport(text, line, path, true, columns[index]));
}

/** The only `using` of a line, at its start. Other code can follow it. */
function singleImport(text: ScannedText, line: number): ScannedImport[] {
    const path = formatter.extractPathFromImport(text.lines[line]);
    if (!path) {
        return [];
    }
    const classification = text.classifications[line];
    // Read from the code, or a trailing comment would count as lost text.
    const sharesLine = formatter.textAfterImport(classification.codeWithoutComments) !== "";
    return [lineImport(text, line, path, sharesLine, sharesLine ? columnsOfPaths([path], classification)[0] : undefined)];
}

function lineImport(text: ScannedText, line: number, path: string, rebuildLosesText: boolean, columns: ColumnSpan | undefined): ScannedImport {
    return {
        path,
        startLine: line,
        endLine: line,
        anchorsCommentBelow: opensCommentBelow(text, line, line),
        rebuildLosesText,
        trailingComment: ImportFormatter.extractTrailingComment(text.lines[line].trim()),
        columns,
    };
}

function opensCommentBelow({ classifications }: ScannedText, startLine: number, endLine: number): boolean {
    return classifications[endLine].endsInsideBlockComment || classifications.slice(startLine, endLine + 1).some(({ opensIndentedComment }) => opensIndentedComment);
}

/**
 * The imports that a writer may rebuild or move. To ask whether a path is
 * imported, read the unfiltered scan.
 */
export function rewritableImports(scannedImports: ScannedImport[]): ScannedImport[] {
    return scannedImports.filter((imp) => !isPinned(imp));
}

/** The imports that must stay on their lines: the complement of rewritableImports. */
export function pinnedImports(scannedImports: ScannedImport[]): ScannedImport[] {
    return scannedImports.filter(isPinned);
}

function isPinned(imp: ScannedImport): boolean {
    return imp.anchorsCommentBelow || imp.rebuildLosesText;
}

/**
 * The path of every `using` in the file, at any indentation, module import and
 * local-scope using alike.
 *
 * A caller reads "all absolute" as permission to remove an import, so when in
 * doubt this reports a path rather than leaves it out: one in string text
 * counts here.
 */
export function allUsingPaths(lines: string[]): string[] {
    const classifications = classifyLines(lines);

    return classifications.flatMap((classification, line) => {
        if (classification.kind === "comment") {
            return [];
        }
        const pathLine = indentedPairPathLine(classifications, line);
        const pairPath = pathLine === -1 ? "" : ImportFormatter.stripTrailingComment(lines[pathLine]);
        return [...usingPathsIn(classification.codeWithoutComments), ...(bracedUsingSpan(classifications, line)?.paths ?? []), ...(pairPath ? [pairPath] : [])];
    });
}

/** An import statement a path conversion may act on, with the line it occupies. */
export interface ConvertibleImport {
    /** The statement text, trimmed, exactly as it appears on its line. */
    statement: string;
    line: number;
}

/**
 * The import statements that a path conversion may act on. A conversion
 * replaces one whole line, so an import on several lines is left out, and so is
 * one that names a module alias of the file, because its author chose the short
 * name.
 */
export function scanConvertibleImports(lines: string[]): ConvertibleImport[] {
    const aliases = scanModuleAliases(lines);
    return rewritableImports(scanModuleImports(lines))
        .filter((imp) => imp.startLine === imp.endLine && !rootsAtModuleAlias(imp.path, aliases))
        .map((imp) => ({ statement: lines[imp.startLine].trim(), line: imp.startLine }));
}
