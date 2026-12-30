import { ImportFormatter } from "./ImportFormatter";
import { splitOutsideQuotes } from "./importPaths";
import { LineClassification } from "./lineClassification";
import { braceLeftOpen, closingBrace } from "./statementSpans";

const formatter = new ImportFormatter();

/** A half-open span on one line, in UTF-16 offsets into the raw line. */
export interface ColumnSpan {
    start: number;
    end: number;
}

/** The ends of a multi-line span: `start` is a raw column on its first line, `end` the raw column just past it on its last. */
export interface SpanColumns {
    start: number;
    end: number;
}

/** Every complete `using` statement in `text`, in written order, with its offsets there. */
function usingStatementsIn(text: string): { path: string; start: number; end: number }[] {
    const statements: { path: string; start: number; end: number }[] = [];
    // The lookbehind keeps out the end of an identifier, such as `Housing`.
    for (const { index } of text.matchAll(/(?<![A-Za-z0-9_])using/g)) {
        const match = formatter.matchImportAt(text, index);
        if (match) {
            statements.push({ path: match.path, start: index, end: match.end });
        }
    }
    return statements;
}

/** The path of every complete `using` statement in the code of a line, module import and local-scope using alike. */
export function usingPathsIn(code: string): string[] {
    return usingStatementsIn(code).map(({ path }) => path);
}

/**
 * The raw columns of each of the `paths` read from a line, or undefined for all
 * of them where `masked` reads other statements there, as it does when a
 * comment splits a token.
 */
export function columnsOfPaths(paths: string[], { masked }: LineClassification): (ColumnSpan | undefined)[] {
    const statements = usingStatementsIn(masked);
    const isSameLine = statements.length === paths.length && statements.every(({ path }, index) => path === paths[index]);
    return paths.map((_, index) => (isSameLine ? { start: statements[index].start, end: statements[index].end } : undefined));
}

/** A braced `using` clause that ends on a later line than it starts. */
export interface BracedUsingSpan {
    /** More than one only where the file does not compile, as in the middle of an edit. */
    paths: string[];
    /** The line of the closing brace. */
    endLine: number;
    /** Undefined where the masked lines read another clause. */
    columns: SpanColumns | undefined;
}

/** Matches code that ends in a statement-head `using`, at the start of the line or after a `;`. */
const USING_CLAUSE_HEAD = /(?:^|;)\s*using\s*$/;

/**
 * The braced `using` that the last statement on `opener` leaves open, at any
 * indentation, or null where there is none or the file never closes it.
 */
export function bracedUsingSpan(classifications: LineClassification[], opener: number): BracedUsingSpan | null {
    const open = braceLeftOpen(classifications, opener, "codeOutsideLiterals");
    const openerCode = classifications[opener].codeOutsideLiterals;
    if (!open || !USING_CLAUSE_HEAD.test(open.line === opener ? openerCode.slice(0, open.column) : openerCode)) {
        return null;
    }
    const close = closingBrace(classifications, open, "codeOutsideLiterals");
    if (!close) {
        return null;
    }

    const paths: string[] = [];
    for (let line = open.line; line <= close.line; line++) {
        const { kind, codeOutsideLiterals } = classifications[line];
        // The text of a line in an indented comment still holds its path.
        if (kind !== "code") {
            continue;
        }
        const clause = codeOutsideLiterals.slice(line === open.line ? open.column + 1 : 0, line === close.line ? close.column : undefined);
        const elements = splitOutsideQuotes(clause, ";").map(({ text }) => text.trim());
        paths.push(...elements.filter((element) => ImportFormatter.isModuleImport("using:", element, { atFileScope: true })));
    }
    return { paths, endLine: close.line, columns: bracedSpanColumns(classifications, opener, close.line) };
}

/** The raw columns of the braced clause from `opener` to `endLine`, or undefined where `masked` reads another clause. */
function bracedSpanColumns(classifications: LineClassification[], opener: number, endLine: number): SpanColumns | undefined {
    const open = braceLeftOpen(classifications, opener, "masked");
    const close = open && closingBrace(classifications, open, "masked");
    if (!open || close?.line !== endLine) {
        return undefined;
    }
    const { masked } = classifications[opener];
    const start = (open.line === opener ? masked.slice(0, open.column) : masked).search(/\busing\s*$/);
    return start === -1 ? undefined : { start, end: close.column + 1 };
}
