import * as vscode from "vscode";
import { logger, settingsFor } from "../utils";
import { DiagnosticPosition, DiagnosticPositionsByPath, DiagnosticPositionsByStatement, ModuleImport, QualifiedNameReplacement } from "../types";
import { EditFailure, EditOutcome } from "./EditOutcome";
import { ImportFormatter } from "./ImportFormatter";
import { verifyOrganizedRewrite } from "./ImportRewriteGuard";
import { findModuleBody } from "./moduleBody";
import {
    allUsingPaths,
    braceLeftOpen,
    classifyLines,
    closingBrace,
    indentedBodyLine,
    indentedPairPathLine,
    LINE_SPLIT,
    LineClassification,
    pinnedImports,
    rewritableImports,
    scanModuleImports,
    ScannedImport,
} from "./ImportScanner";

/** The line ending a document is written with. */
export type LineEnding = "\r\n" | "\n";

/**
 * Detects the dominant line ending of a text, or null when it has no line
 * break at all and therefore carries no evidence either way.
 *
 * Every writer joins with this rather than a hardcoded "\n": on Windows
 * `files.eol` resolves to CRLF, so joining with LF produces a mixed-ending
 * buffer and, because the rebuilt text can then never equal the original,
 * defeats the `organized === text` short-circuit in organizeImports.
 *
 * The text is the authority, not TextDocument.eol: the two can disagree, and
 * only matching what is actually in the buffer keeps a rebuild idempotent.
 */
export function detectEol(text: string): LineEnding | null {
    const crlf = (text.match(/\r\n/g) ?? []).length;
    const lf = (text.match(/\n/g) ?? []).length - crlf;
    if (crlf === 0 && lf === 0) {
        return null;
    }
    // A tie means the text is already mixed; LF is the portable choice.
    return crlf > lf ? "\r\n" : "\n";
}

/** The line ending VS Code writes new lines with in this document. */
function documentEol(document: vscode.TextDocument): LineEnding {
    return document.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
}

/**
 * The line ending every write into this document must use. One home for the
 * policy so the writers cannot drift apart on it.
 */
function resolveEol(document: vscode.TextDocument, text: string): LineEnding {
    return detectEol(text) ?? documentEol(document);
}

/** A rewrite of lines [start, endExclusive) as `newLines`. Equal bounds insert above `start`. */
export interface LineSplice {
    start: number;
    endExclusive: number;
    newLines: string[];
}

/**
 * `text` with every splice applied, or null where two overlap or one reaches
 * outside its lines. No placement branch emits either shape, so a null is a
 * composition bug - and it has to be answered here rather than by the rewrite
 * guard, which compares paths as a set and so cannot see an import written
 * twice by overlapping splices.
 *
 * A line no splice touches comes back byte for byte, its own line ending
 * included - rejoining the whole document with one ending would rewrite lines
 * the caller never asked about, in a file whose endings are mixed. Only the
 * spliced-in lines take `eol`, each written with an ending after it; a run
 * appended past the last line instead opens with one and closes without, the
 * one way to extend a document that does not end in a line break.
 *
 * Insertions at one line keep their given order, and an insertion at the start
 * of a replaced range goes first, as VS Code applies a WorkspaceEdit's.
 */
export function spliceLines(text: string, splices: LineSplice[], eol: LineEnding): string | null {
    const lineStarts = [0];
    for (let i = 0; i < text.length; i++) {
        if (text[i] === "\n") {
            lineStarts.push(i + 1);
        }
    }
    const lineCount = lineStarts.length;
    const raw = (fromLine: number, toLineExclusive: number): string => {
        if (fromLine >= lineCount) {
            return "";
        }
        return text.slice(lineStarts[fromLine], toLineExclusive < lineCount ? lineStarts[toLineExclusive] : text.length);
    };

    const ordered = [...splices].sort((a, b) => a.start - b.start || a.endExclusive - b.endExclusive);

    let out = "";
    let cursor = 0;
    for (const splice of ordered) {
        if (splice.start < cursor || splice.endExclusive < splice.start || splice.endExclusive > lineCount) {
            return null;
        }
        out += raw(cursor, splice.start);
        if (splice.newLines.length === 0) {
            // Nothing to write; falling through would open a past-the-end run
            // with a break it never closes.
            cursor = splice.endExclusive;
            continue;
        }
        if (splice.start >= lineCount) {
            // A file that ended in a line break still does after the append;
            // one that did not stays that way, with the run's opening break
            // the one separator the append adds.
            out += eol + splice.newLines.join(eol) + (text.endsWith("\n") ? eol : "");
        } else {
            for (const line of splice.newLines) {
                out += line + eol;
            }
        }
        cursor = splice.endExclusive;
    }
    out += raw(cursor, lineCount);
    return out;
}

/**
 * A replacement of characters [start, end) with `newText`. Offsets are UTF-16
 * units into the text the splice was computed from, which is how VS Code
 * positions count as well.
 */
export interface TextSplice {
    start: number;
    end: number;
    newText: string;
}

/**
 * The one line-aligned edit that turns `before` into `after`, or null when the
 * two already match.
 *
 * Character-offset arithmetic rather than a line diff, for two shapes a line
 * diff gets wrong: a hunk reaching the end of a document with no trailing
 * newline, where rejoining lines invents one; and a rebuild that only
 * normalizes line endings, whose lines all compare equal while the text does
 * not. Both bounds sit on a line start or the text's own end, so the range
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

    // Bounded away from the snapped prefix in both texts, so the two never
    // claim one character twice.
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

/**
 * The position of `offset` in `text`, counting lines by "\n". Computed from
 * the text a splice was measured against, never from the document, which may
 * disagree with it by the time the edit is built.
 */
function positionAt(text: string, offset: number): vscode.Position {
    let line = 0;
    let lineStart = 0;
    for (let i = 0; i < offset; i++) {
        if (text[i] === "\n") {
            line++;
            lineStart = i + 1;
        }
    }
    return new vscode.Position(line, offset - lineStart);
}

/**
 * The end, exclusive, of the run of comment and blank lines a file opens with.
 *
 * That run is the file header - a licence, an attribution, a description of
 * what the file is - and it belongs above the import block rather than below
 * it. Rebuilding the block at line 0 puts the header into the middle of the
 * file, which is the one place a header must never be.
 *
 * Position identifies it, never content: the first line carrying code ends the
 * header, whether that line is an import or anything else. A header therefore
 * stays put even in a file whose imports sit further down among code, where
 * everything else is hoisted past it.
 *
 * A run of nothing but blank lines is not a header: it describes nothing, and
 * it is dropped here as it always was.
 *
 * Neither is the run an unterminated `<#` swallowed. A block comment left open
 * runs to the end of the buffer, so a run reaching that end has no line below
 * it to write an import on and naming it would put the import inside the
 * comment - where the scanner cannot see it, and the next compile adds it
 * again. Only the closed lines above the opener are header.
 *
 * The opening run wins over the annotation rule below, so a comment on line 0
 * written against the first import stays at the top of the block rather than
 * following that import down through a sort. Line 0 is ambiguous - a file
 * header and a first-import annotation are written identically - and of the
 * two readings only this one leaves the comment where the author put it. The
 * other relocates a licence into the middle of the import block.
 */
function headerLineCount(classifications: LineClassification[]): number {
    let end = 0;
    while (end < classifications.length && classifications[end].kind !== "code") {
        end++;
    }

    // Step back over the run an unclosed opener holds, to the line that opener
    // sits on. Back to that line and no further: a header closed above it is
    // still a header, and starting from 0 instead would write the import above
    // a licence, which is the placement this function exists to prevent.
    //
    // Reached only where the walk found no code line at all, since a line below
    // one ending inside a block comment cannot be code.
    if (end === classifications.length) {
        while (end > 0 && classifications[end - 1].endsInsideBlockComment) {
            end--;
        }
    }

    return classifications.slice(0, end).some((classification) => classification.kind === "comment") ? end : 0;
}

/**
 * The first line of the comment run written directly above an import, which is
 * the annotation of that import and has to travel with it. Returns the
 * import's own start line when nothing is attached.
 *
 * A blank line ends the run: a comment separated from an import by one is
 * loose prose about the region, not a label for the statement below it. So
 * does `firstAttachableLine`, the end of the header - see headerLineCount for
 * why the file's opening comment run is read as a header rather than as the
 * first import's annotation.
 */
function attachedCommentStart(importStartLine: number, classifications: LineClassification[], firstAttachableLine: number): number {
    let start = importStartLine;
    while (start > firstAttachableLine && classifications[start - 1].kind === "comment") {
        start--;
    }

    // Never carry away half a comment. Where the run begins inside one opened
    // above it - a `<# ... #>` whose opener is an import line that cannot
    // move, or the indented body of a `<#>` marker the run does not reach -
    // moving those lines would leave the opener behind to swallow whatever
    // followed it and strand the rest somewhere it no longer reads as comment.
    while (start < importStartLine && classifications[start].continuesCommentAbove) {
        start++;
    }

    return start;
}

/**
 * The last line an import owns: its own statement, the body of any comment it
 * opens, the path line of an indented `using:` pair, and the body of a
 * definition on its line, indented or in braces. A new import written at
 * column 0 inside that span would land in a comment or cut a body off from its
 * opener.
 *
 * The rules alternate because each can extend a span that another then extends
 * again. The pair and brace rules go first: only the opener line carries the
 * `using:` or the `{`, so another rule taken before them would step past it.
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
        if (end + 1 < classifications.length && classifications[end + 1].continuesCommentAbove) {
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
 * writable line below it.
 *
 * An import whose span ends the file inside an unclosed `<#` is skipped: a
 * statement written after it would be comment text, which the scan does not see
 * and would add again on the next compile.
 */
function lineBelowImports(imports: ScannedImport[], classifications: LineClassification[]): number {
    let line = -1;
    for (const imp of imports) {
        const spanEnd = importSpanEnd(imp, classifications);
        const isUnclosedComment = spanEnd === classifications.length - 1 && classifications[spanEnd].endsInsideBlockComment;
        if (!isUnclosedComment) {
            line = Math.max(line, spanEnd + 1);
        }
    }
    return line;
}

/** For a caller that cannot name the diagnostic behind a path. */
const NO_DIAGNOSTIC_POSITIONS: DiagnosticPositionsByPath = new Map();

/** The options every rebuild takes, whichever placement policy runs it. */
export interface RebuildOptions {
    preferDotSyntax: boolean;
    sortAlphabetically: boolean;
    importGrouping: string;
    /** Line ending to use when the text has no line break to detect one from. */
    fallbackEol?: LineEnding;
}

/**
 * Managing a document's import block: adding the imports a diagnostic asked
 * for, reorganizing what is there, and the blank lines after it.
 *
 * The three share one set of placement rules, which is why they share a class:
 * where an import may go depends on which of the imports already there are
 * relative and which are pinned to their line.
 *
 * Converting an existing import between path forms is ImportPathConverter's,
 * and is the one write into an import line that does not come from here.
 */
export class ImportDocumentEditor {
    private readonly formatter: ImportFormatter;

    /**
     * The write queued last for each document, keyed on its URI, or no entry
     * once nothing is queued. See serialize.
     */
    private readonly writes = new Map<string, Promise<void>>();

    constructor(
        private outputChannel: vscode.OutputChannel,
        formatter: ImportFormatter,
    ) {
        this.formatter = formatter;
    }

    /**
     * Runs `write` once every write already queued for `document` has settled,
     * and queues it as the one the next caller waits behind.
     *
     * Each writer reads the document, computes an edit from that text and
     * applies it as three separate steps, so two overlapping writes both
     * compute against the text as it was before either applied, and the second
     * lands at coordinates the first has already invalidated. A WorkspaceEdit
     * carries no document version and applyEdit accepts none, so there is
     * nothing for the apply itself to fail on. Waiting here is what makes the
     * second write read the first one's result.
     *
     * The whole body of a writer has to sit inside `write`, the read included -
     * a read taken before the wait is exactly the stale snapshot this exists to
     * prevent. The spacing pass a writer runs on its own result calls the
     * unserialized applyEmptyLinesAfterImports for the same reason it must:
     * queued here it would wait on the write running it.
     *
     * A document's queue only ever moves on when its applyEdit settles. Nothing
     * times one out, so a write that never settles holds every write behind it.
     */
    private serialize<T>(document: vscode.TextDocument, write: () => Promise<T>): Promise<T> {
        const key = document.uri.toString();
        const previous = this.writes.get(key) ?? Promise.resolve();

        // The queued promise below never rejects, so only the first arm can run
        // today. The second is what keeps that from being load-bearing: a
        // predecessor that failed is a write that is over, not a reason to
        // abandon the queue behind it.
        const run = previous.then(write, write);

        // Settling rather than rejecting, so a failed write does not reject
        // every write queued behind it as well.
        const queued = run.then(
            () => undefined,
            () => undefined,
        );
        this.writes.set(key, queued);

        void queued.then(() => {
            // Only when nothing queued behind this one, which would otherwise
            // lose its predecessor and run against a document still being
            // written.
            if (this.writes.get(key) === queued) {
                this.writes.delete(key);
            }
        });

        return run;
    }

    /**
     * The comment trailing each import, keyed on the statement a rebuild emits
     * for its path.
     *
     * Keyed on the formatted statement rather than on a line, because that is
     * the only handle a writer still has once it has sorted and grouped a list
     * of paths - the same reason buildOrganizedContent keys the comments
     * written *above* an import that way.
     *
     * Deduplication keeps one statement for a repeated path, so the comments of
     * its several occurrences are concatenated rather than replaced: keeping
     * only the last would delete text the author wrote. They stay on one line,
     * which is where they were, and a `#` comment runs to the end of it.
     */
    private trailingCommentsByStatement(scannedImports: ScannedImport[], preferDotSyntax: boolean): Map<string, string> {
        const byStatement = new Map<string, string>();
        for (const imp of scannedImports) {
            // An anchored import has a trailing comment like any other, and its
            // is the marker that anchors it. Restoring that onto a rebuilt line
            // is what puts the marker somewhere it was not written, so it is
            // refused here rather than only by every caller passing a filtered
            // list. A statement sharing its span is refused for the same
            // reason: what trails it is the rest of the span, not an annotation
            // to re-emit.
            if (!imp.trailingComment || imp.anchorsCommentBelow || imp.rebuildLosesText) {
                continue;
            }
            const statement = this.formatter.formatImportStatement(imp.path, preferDotSyntax);
            const existing = byStatement.get(statement);
            byStatement.set(statement, existing ? `${existing} ${imp.trailingComment}` : imp.trailingComment);
        }
        return byStatement;
    }

    /**
     * Puts an import's trailing comment back on the statement rebuilt from its
     * path. A group separator groupAndFormatImports emits is left alone: no
     * path formats to one, so none is ever a key.
     */
    private withTrailingComment(statement: string, trailingByStatement: Map<string, string>): string {
        const trailing = trailingByStatement.get(statement);
        return trailing ? `${statement} ${trailing}` : statement;
    }

    /**
     * Whether one of `diagnosticPositions` lies in the text of `imp`, which
     * means that the compiler could not resolve that import.
     *
     * A line can hold another statement, so where the scan measured the
     * import's own columns, a diagnostic outside them is about the other
     * statement and does not count.
     */
    private isDiagnosed(imp: ScannedImport, diagnosticPositions: readonly DiagnosticPosition[]): boolean {
        const columns = imp.columns;
        if (columns) {
            return diagnosticPositions.some((position) => position.line === imp.startLine && position.character >= columns.start && position.character < columns.end);
        }
        const spanColumns = imp.spanColumns;
        if (spanColumns) {
            return diagnosticPositions.some((position) =>
                position.line === imp.startLine
                    ? position.character >= spanColumns.start
                    : position.line === imp.endLine
                      ? position.character < spanColumns.end
                      : position.line > imp.startLine && position.line < imp.endLine,
            );
        }
        return diagnosticPositions.some((position) => position.line >= imp.startLine && position.line <= imp.endLine);
    }

    /** The highest of `imports` that a diagnostic asking for `path` was reported on. */
    private highestDiagnosed(imports: ScannedImport[], path: string, diagnosticPositionsByPath: DiagnosticPositionsByPath): ScannedImport | undefined {
        const positions = diagnosticPositionsByPath.get(path) ?? [];
        return imports.filter((imp) => this.isDiagnosed(imp, positions)).sort((a, b) => a.startLine - b.startLine)[0];
    }

    /**
     * `text` with each import moved up that a diagnostic on a relative import
     * above it asks for, comments attached to it included, and the positions
     * of the diagnostics in the returned text.
     *
     * Only a relative import is a reason to move, and only an absolute one
     * moves: a relative one could lose the import that it resolves through.
     * An import that is pinned to its line stays there.
     */
    private moveImportsUp(text: string, diagnosticPositionsByPath: DiagnosticPositionsByPath, eol: LineEnding): { text: string; diagnosticPositionsByPath: DiagnosticPositionsByPath } {
        const unchanged = { text, diagnosticPositionsByPath };
        if (diagnosticPositionsByPath.size === 0) {
            return unchanged;
        }

        const lines = text.split(LINE_SPLIT);
        const classifications = classifyLines(lines);
        const headerEnd = headerLineCount(classifications);
        const imports = scanModuleImports(lines);
        const movable = rewritableImports(imports);
        const relativeImports = imports.filter((imp) => this.formatter.resolvesAgainstScopeAbove(imp.path));

        const moves: { start: number; endExclusive: number; target: number }[] = [];
        for (const path of this.newPaths([...diagnosticPositionsByPath.keys()], new Set())) {
            if (this.formatter.resolvesAgainstScopeAbove(path)) {
                continue;
            }
            const consumer = this.highestDiagnosed(relativeImports, path, diagnosticPositionsByPath);
            if (!consumer || imports.some((imp) => imp.path === path && imp.startLine <= consumer.endLine)) {
                continue;
            }
            const provider = movable.find((imp) => imp.path === path);
            if (provider) {
                moves.push({
                    start: attachedCommentStart(provider.startLine, classifications, headerEnd),
                    endExclusive: provider.endLine + 1,
                    target: attachedCommentStart(consumer.startLine, classifications, headerEnd),
                });
            }
        }
        if (moves.length === 0) {
            return unchanged;
        }

        const splices = moves.flatMap(({ start, endExclusive, target }) => [
            { start: target, endExclusive: target, newLines: lines.slice(start, endExclusive) },
            { start, endExclusive, newLines: [] },
        ]);
        const movedText = spliceLines(text, splices, eol);
        if (movedText === null) {
            return unchanged;
        }

        // The original line numbers in their new order, so that a diagnostic
        // still points at its import after the move.
        const lineOrder = lines.flatMap((_, line) => {
            const movedHere = moves.filter(({ target }) => target === line).flatMap(({ start, endExclusive }) => Array.from({ length: endExclusive - start }, (_, offset) => start + offset));
            const isMovedAway = moves.some(({ start, endExclusive }) => line >= start && line < endExclusive);
            return isMovedAway ? movedHere : [...movedHere, line];
        });
        const newLineOf = new Map(lineOrder.map((oldLine, newLine) => [oldLine, newLine]));
        const movedPositions = new Map(
            [...diagnosticPositionsByPath].map(([path, positions]) => [path, positions.map((position) => ({ line: newLineOf.get(position.line) ?? position.line, character: position.character }))]),
        );
        return { text: movedText, diagnosticPositionsByPath: movedPositions };
    }

    /**
     * Whether moveImportUp would change the document: the file has the import
     * that `importStatement` names below the import that `diagnosticPosition`
     * reports on, and a move can fix the error.
     */
    canMoveImportUp(document: vscode.TextDocument, importStatement: string, diagnosticPosition: DiagnosticPosition): boolean {
        const text = document.getText();
        return this.textWithImportMovedUp(document, text, importStatement, diagnosticPosition) !== text;
    }

    /**
     * Moves the import that `importStatement` names directly above the import
     * that `diagnosticPosition` reports on. Rejected also when the document no
     * longer has a move to make.
     */
    async moveImportUp(document: vscode.TextDocument, importStatement: string, diagnosticPosition: DiagnosticPosition): Promise<EditOutcome> {
        return this.serialize(document, async () => {
            const text = document.getText();
            const target = this.textWithImportMovedUp(document, text, importStatement, diagnosticPosition);
            if (target === text) {
                logger.debug("ImportDocumentEditor", "No import to move up");
                return "rejected";
            }

            return this.applyRebuiltText(document, text, target, [], {
                unchanged: "No import to move up",
                refuse: "Refusing to move an import up",
                applied: "Moved an import up",
                failed: "Failed to move an import up",
                errored: "Error moving an import up",
            });
        });
    }

    /**
     * Replaces an identifier with its qualified name. False when the edit is
     * rejected, and when the line is no longer the one the replacement was
     * offered for.
     */
    async replaceWithQualifiedName(document: vscode.TextDocument, { identifier, qualifiedName, position, lineText }: QualifiedNameReplacement): Promise<boolean> {
        return this.serialize(document, async () => {
            const { line, character } = position;
            if (document.getText().split(LINE_SPLIT)[line] !== lineText) {
                logger.debug("ImportDocumentEditor", `No replacement of ${identifier}: its line changed`);
                return false;
            }

            const edit = new vscode.WorkspaceEdit();
            edit.replace(document.uri, new vscode.Range(new vscode.Position(line, character), new vscode.Position(line, character + identifier.length)), qualifiedName);
            return this.applyEdit(edit, {
                applied: "Replaced an identifier with its qualified name",
                failed: "Failed to replace an identifier",
                errored: "Error replacing an identifier",
            });
        });
    }

    private textWithImportMovedUp(document: vscode.TextDocument, text: string, importStatement: string, diagnosticPosition: DiagnosticPosition): string {
        const path = this.formatter.extractPathFromImport(importStatement);
        return path ? this.moveImportsUp(text, new Map([[path, [diagnosticPosition]]]), resolveEol(document, text)).text : text;
    }

    /**
     * Whether two imports may change places. Only two absolute ones may: a
     * relative path depends on which imports are above it. An import never
     * constrains a copy of itself.
     */
    private mayCross(a: string, b: string): boolean {
        return a === b || !(this.formatter.resolvesAgainstScopeAbove(a) || this.formatter.resolvesAgainstScopeAbove(b));
    }

    /**
     * `paths` trimmed, without blanks, duplicates and `importedPaths`.
     * Absolute paths come first, because a new relative one can need a new
     * absolute one above it.
     */
    private newPaths(paths: string[], importedPaths: ReadonlySet<string>): string[] {
        const unique = Array.from(new Set(paths.map((path) => path.trim()))).filter((path) => path.length > 0 && !importedPaths.has(path));
        const isRelative = (path: string) => this.formatter.resolvesAgainstScopeAbove(path);
        return [...unique.filter((path) => !isRelative(path)), ...unique.filter(isRelative)];
    }

    /**
     * A splice writing a run of import statements on their own lines at
     * `line`. Past the end of the document the statements append with no
     * blank line after them: nothing follows the run, so the blank would only
     * add a trailing empty line.
     */
    private insertSplice(line: number, lineCount: number, statements: string[], blankLineAfter: boolean): LineSplice {
        const start = Math.min(line, lineCount);
        const newLines = blankLineAfter && line < lineCount ? [...statements, ""] : [...statements];
        return { start, endExclusive: start, newLines };
    }

    /**
     * The paths among `movable` that keep the lines they were written on,
     * because a block at the top would carry them across a fixed import that
     * they may not cross. An import held this way is itself fixed, and can hold
     * the ones below it.
     *
     * Keyed on the path, because the block is built from sets of paths: keying
     * on the import would delete a copy that the block then declines to write.
     */
    private groundedPaths(pinned: ScannedImport[], movable: ScannedImport[]): Set<string> {
        const grounded = new Set<string>();
        for (;;) {
            const fixed = [...pinned, ...movable.filter((imp) => grounded.has(imp.path))];
            const held = movable.filter((imp) => !grounded.has(imp.path) && fixed.some((other) => other.startLine < imp.startLine && !this.mayCross(other.path, imp.path)));
            if (held.length === 0) {
                return grounded;
            }
            held.forEach((imp) => grounded.add(imp.path));
        }
    }

    /**
     * Writes the statements whose paths the document does not already import,
     * then normalizes the blank lines after the block.
     *
     * Where they go is `behavior.preserveImportLocations`: with it on, see
     * buildPreservedContent; with it off, see buildOrganizedContent.
     *
     * @param diagnosticPositionsByStatement The start positions of the diagnostics
     *   that asked for each statement, keyed on the statement as it appears in
     *   `importStatements`.
     * @returns The number of imports written, 0 when the document already has
     *   them all, or why the document was left unchanged.
     */
    async addImportsToDocument(document: vscode.TextDocument, importStatements: string[], diagnosticPositionsByStatement?: DiagnosticPositionsByStatement): Promise<number | EditFailure> {
        return this.serialize(document, () => this.applyImports(document, importStatements, diagnosticPositionsByStatement));
    }

    /**
     * Writes an import as the first line of a module's body.
     *
     * @returns 1, 0 when the body already has it, or "rejected", also when the
     *   document no longer has a body for it, see findModuleBody.
     */
    async addImportToModule(document: vscode.TextDocument, { importStatement, moduleChain }: ModuleImport): Promise<number | EditFailure> {
        return this.serialize(document, async () => {
            const text = document.getText();
            const body = findModuleBody(text, moduleChain);
            if (!body) {
                logger.warn("ImportDocumentEditor", `No place for an import in module ${moduleChain.join(".")}`);
                return "rejected";
            }
            const path = this.formatter.extractPathFromImport(importStatement);
            if (path && body.importedPaths.has(path)) {
                return 0;
            }

            const edit = new vscode.WorkspaceEdit();
            edit.insert(document.uri, new vscode.Position(body.firstLine, 0), body.indent + importStatement + resolveEol(document, text));
            const isApplied = await this.applyEdit(edit, {
                applied: `Added an import to module ${moduleChain.join(".")}`,
                failed: "Failed to add an import to a module",
                errored: "Error adding an import to a module",
            });
            return isApplied ? 1 : "rejected";
        });
    }

    /** addImportsToDocument, without the wait for the writes ahead of it. */
    private async applyImports(document: vscode.TextDocument, importStatements: string[], diagnosticPositionsByStatement?: DiagnosticPositionsByStatement): Promise<number | EditFailure> {
        logger.info("ImportDocumentEditor", `Adding ${importStatements.length} import statements to document`);

        const config = settingsFor(document.uri);
        const preferDotSyntax = config.get<string>("behavior.importSyntax", "curly") === "dot";
        const preserveImportLocations = config.get<boolean>("behavior.preserveImportLocations", true);
        const sortAlphabetically = config.get<boolean>("behavior.sortImportsAlphabetically", true);
        const importGrouping = config.get<string>("behavior.importGrouping", "none");

        logger.debug("ImportDocumentEditor", `Import statements received:${preserveImportLocations ? " (locations will be preserved)" : ""} Sort: ${sortAlphabetically} Grouping: ${importGrouping}`);
        importStatements.forEach((statement) => {
            logger.debug("ImportDocumentEditor", `- ${statement}`);
        });

        const text = document.getText();

        // Existence is judged from every import, a pinned one included: it is
        // imported, so nothing needs adding for it.
        const existingPaths = new Set<string>(scanModuleImports(text.split(LINE_SPLIT)).map((imp) => imp.path));

        const newImportPaths = new Set<string>();
        // Re-keyed from the statement the caller holds to the path every
        // placement rule works in, and concatenated where two statements
        // share a path: a second diagnostic asking for the same import is
        // further evidence, not a replacement for the first.
        const diagnosticPositionsByPath = new Map<string, DiagnosticPosition[]>();
        importStatements.forEach((imp) => {
            const path = this.formatter.extractPathFromImport(imp);
            if (path && !existingPaths.has(path)) {
                logger.debug("ImportDocumentEditor", `New import needed: ${path}`);
                newImportPaths.add(path);

                const diagnosticPositions = diagnosticPositionsByStatement?.get(imp);
                if (diagnosticPositions?.length) {
                    diagnosticPositionsByPath.set(path, [...(diagnosticPositionsByPath.get(path) ?? []), ...diagnosticPositions]);
                }
            }
        });

        if (newImportPaths.size === 0) {
            logger.debug("ImportDocumentEditor", "No new imports needed, skipping update");
            return 0;
        }

        const options: RebuildOptions = { preferDotSyntax, sortAlphabetically, importGrouping, fallbackEol: documentEol(document) };
        const requestedPaths = Array.from(newImportPaths);
        const target = preserveImportLocations
            ? this.buildPreservedContent(text, requestedPaths, options, diagnosticPositionsByPath)
            : this.buildOrganizedContent(text, requestedPaths, options, diagnosticPositionsByPath);

        // Neither builder may answer null here: the paths are non-empty and
        // none is imported yet, so a null is buildPreservedContent refusing
        // colliding splices rather than "nothing to do".
        if (target === null) {
            logger.error("ImportDocumentEditor", "Refusing to update imports: the rebuilt text could not be composed");
            return "refused";
        }

        const outcome = await this.applyRebuiltText(document, text, target, requestedPaths, {
            unchanged: "No import changes needed, skipping update",
            refuse: "Refusing to update imports",
            applied: "Successfully updated imports in document",
            failed: "Failed to update imports in document",
            errored: "Error updating imports",
        });
        return outcome === "applied" ? requestedPaths.length : outcome;
    }

    /**
     * Applies a rebuilt document text as one minimal, line-aligned edit, after
     * the rewrite guard has read the whole text back.
     *
     * `text` must be the exact string the rebuild read: the splice's offsets
     * are coordinates in it, and reading the document again here would hand
     * them to a buffer an edit may have moved under us.
     */
    private async applyRebuiltText(
        document: vscode.TextDocument,
        text: string,
        target: string,
        requestedPaths: readonly string[],
        messages: { unchanged: string; refuse: string; applied: string; failed: string; errored: string },
    ): Promise<EditOutcome> {
        if (target === text) {
            logger.debug("ImportDocumentEditor", messages.unchanged);
            return "applied";
        }

        const refusal = verifyOrganizedRewrite(text, target, requestedPaths);
        if (refusal) {
            logger.error("ImportDocumentEditor", `${messages.refuse}: ${refusal}`);
            return "refused";
        }

        // Null only for equal texts, which the skip above already answered.
        const splice = minimalSplice(text, target)!;
        const edit = new vscode.WorkspaceEdit();
        edit.replace(document.uri, new vscode.Range(positionAt(text, splice.start), positionAt(text, splice.end)), splice.newText);

        if (!(await this.applyEdit(edit, messages))) {
            return "rejected";
        }

        await this.applyEmptyLinesAfterImports(document);
        return "applied";
    }

    /** Applies `edit` and logs the outcome. False when VS Code rejects the edit or throws. */
    private async applyEdit(edit: vscode.WorkspaceEdit, messages: { applied: string; failed: string; errored: string }): Promise<boolean> {
        try {
            const success = await vscode.workspace.applyEdit(edit);
            logger.info("ImportDocumentEditor", success ? messages.applied : messages.failed);
            return success;
        } catch (error) {
            logger.error("ImportDocumentEditor", `${messages.errored}: ${error}`, error);
            return false;
        }
    }

    /**
     * Computes the document text with each additional path added and no existing
     * line changed. A path goes below the last import, or directly above the
     * highest import that a diagnostic asking for it was reported on, comments
     * attached to that import included. Returns null when every path is already
     * imported.
     */
    buildPreservedContent(text: string, additionalPaths: string[], options: RebuildOptions, diagnosticPositionsByPath: DiagnosticPositionsByPath = NO_DIAGNOSTIC_POSITIONS): string | null {
        const { preferDotSyntax, sortAlphabetically } = options;
        const eol = detectEol(text) ?? options.fallbackEol ?? "\n";
        const lines = text.split(LINE_SPLIT);
        const classifications = classifyLines(lines);
        const headerEnd = headerLineCount(classifications);
        const imports = scanModuleImports(lines);

        const newPaths = this.newPaths(additionalPaths, new Set(imports.map((imp) => imp.path)));
        if (newPaths.length === 0) {
            return null;
        }

        const lineBelowLast = Math.max(lineBelowImports(imports, classifications), headerEnd);
        const pathsByLine = new Map<number, string[]>();
        for (const path of newPaths) {
            const consumer = this.highestDiagnosed(imports, path, diagnosticPositionsByPath);
            const line = consumer ? attachedCommentStart(consumer.startLine, classifications, headerEnd) : lineBelowLast;
            pathsByLine.set(line, [...(pathsByLine.get(line) ?? []), path]);
        }

        const splices = [...pathsByLine].map(([line, paths]) => {
            // Ungrouped, because the separator between two groups would read as
            // a gap in the code around the run.
            const statements = this.formatter.groupAndFormatImports(paths, preferDotSyntax, sortAlphabetically, "none");
            return this.insertSplice(line, lines.length, statements, imports.length === 0);
        });
        return spliceLines(text, splices, eol);
    }

    /**
     * Computes the document text with every module import consolidated into
     * one organized block at the top: existing imports plus additional paths,
     * deduplicated, grouped, sorted, and formatted per the given options.
     * Handles all three Verse import styles, including the indented pair
     * (`using:` plus the indented path on the next line). Local-scope `using`
     * statements are left where they are. Returns null when the document has
     * no module imports and no additional paths (nothing to organize).
     *
     * Comments keep the position they were written in relative to the code
     * they describe: the file's opening comment run stays above the block (see
     * headerLineCount), and a comment written directly above an import travels
     * with that import wherever the sort puts it (see attachedCommentStart).
     *
     * A path an anchored import already provides is not written into the block
     * a second time, whether it arrives as an additional path or as a second
     * live import in the file. The live one is removed, together with the
     * comments written for it - they annotate a statement that no longer
     * exists. That removal happens only in a file whose every module import is
     * an absolute path, because any other import could be resolving its own
     * first segment against the copy being removed; see the withholdIsSafe
     * check.
     *
     * Two imports change places only when both are absolute. An import that the
     * block would carry across a pinned one against that rule keeps its line
     * (see groundedPaths), and an additional path is then written directly
     * below the last import that holds it out of the block. An additional path
     * goes above the import that a diagnostic asking for it was reported on,
     * and so does an existing import below it (see moveImportsUp).
     *
     * A line the rebuild does not touch comes back byte for byte, its own
     * line ending included; the rebuilt block takes the text's dominant
     * ending. Rebuilding an already organized document therefore reproduces
     * it exactly and organizeImports can skip the edit, with two
     * convergences that settle after one further pass: the first rebuild of
     * a mixed-ending block normalizes that block, and a block appended to a
     * comment-only file with no final break gains one on the next rebuild,
     * once the appended import gives the file a code line to insert above.
     */
    buildOrganizedContent(text: string, additionalPaths: string[], options: RebuildOptions, diagnosticPositionsByPath: DiagnosticPositionsByPath = NO_DIAGNOSTIC_POSITIONS): string | null {
        const eol = detectEol(text) ?? options.fallbackEol ?? "\n";
        const moved = this.moveImportsUp(text, diagnosticPositionsByPath, eol);
        const lines = moved.text.split(LINE_SPLIT);
        const classifications = classifyLines(lines);
        // Read from the original text: a comment that a move brought to the top
        // belongs to its import and is no header. Nothing moves into the header,
        // so the count is also correct for the moved text.
        const headerEnd = headerLineCount(classifyLines(text.split(LINE_SPLIT)));
        // A pinned import - one anchored by a comment marker, or one sharing its
        // span with another statement - is neither hoisted nor removed from the
        // body: its line stays exactly where it is, and the rest of the file is
        // organized around it. It is still an import, though, so an additional
        // path it already covers must not be written out a second time - that
        // would duplicate it rather than move it. Both reasons answer that the
        // same way, so the set is keyed on the line staying put rather than on
        // why it does; see ScannedImport.rebuildLosesText.
        const allImports = scanModuleImports(lines);
        const movableImports = rewritableImports(allImports);
        const pinned = pinnedImports(allImports);
        const pinnedPaths = new Set(pinned.map((imp) => imp.path));

        const grounded = this.groundedPaths(pinned, movableImports);
        const hoistableImports = movableImports.filter((imp) => !grounded.has(imp.path));

        const extraPaths = this.newPaths(additionalPaths, new Set(allImports.map((imp) => imp.path)));

        // Module imports have file scope, so the names an anchored import brings
        // in are available to code anywhere in the file, however far down its
        // line sits. A live import of the same path is therefore redundant for
        // code, and writing it into the block would leave the file importing the
        // path twice rather than moving it. The live one is still hoisted below,
        // which is what removes it from the body - only its statement is
        // withheld, along with the comments written for it, which annotate a
        // statement that no longer exists.
        //
        // Withholding it is only safe when no `using` in the file could resolve
        // against it. File scope governs what code can see, but a `using`
        // resolves its own path top-down: a path that is not absolute needs its
        // first segment already in scope above it. The anchored line ends up
        // below the rebuilt block, so withholding the copy above it can strand
        // such a path - in the block, or further down the body where
        // scanModuleImports does not even look, as in a module-definition body.
        //
        // So this asks the whole file, every `using` at every indentation, and
        // withholds only where all of them are absolute. An absolute path needs
        // nothing in scope, so nothing anywhere can be resolving against the
        // copy being removed. A `using` that is not absolute blocks it whichever
        // meaning it carries - judging that needs the enclosing construct, and
        // guessing wrong is what deletes a provider. So the question asked is
        // just the path's form.
        //
        // extraPaths joins the question because those paths are written into the
        // block too. They keep their own unconditional filter above: suppressing
        // one only declines to add an import the file already has, which cannot
        // strand anything, while withholding a line the file already holds can.
        //
        // The cost is declining to tidy any file that holds a bare or dotted
        // `using` anywhere, a local-scope one included. That is the safe
        // direction: the duplicate left behind is legal Verse, and a stranded
        // provider is a file that stops compiling.
        const withholdIsSafe = [...allUsingPaths(lines), ...extraPaths].every((path) => !this.formatter.resolvesAgainstScopeAbove(path));
        const blockImports = withholdIsSafe ? hoistableImports.filter((imp) => !pinnedPaths.has(imp.path)) : hoistableImports;

        // Keyed on the unfiltered set: a file whose only rewritable import is
        // such a duplicate still has work to do, and returning null here would
        // leave the document - and the duplicate - untouched.
        if (movableImports.length === 0 && extraPaths.length === 0) {
            return null;
        }

        const blockPaths = blockImports.map((imp) => imp.path);
        const fixedImports = [...pinned, ...movableImports.filter((imp) => grounded.has(imp.path))];
        const extrasByLine = new Map<number, string[]>();
        for (const path of extraPaths) {
            const consumer = this.highestDiagnosed(blockImports, path, moved.diagnosticPositionsByPath);
            if (consumer) {
                blockPaths.splice(blockPaths.indexOf(consumer.path), 0, path);
                continue;
            }
            const holders = fixedImports.filter((imp) => !this.mayCross(imp.path, path));
            const lineBelowHolders = lineBelowImports(holders, classifications);
            if (lineBelowHolders === -1) {
                blockPaths.push(path);
                continue;
            }
            // The diagnostic wins over the holders: below its import, the new
            // one would leave the error that asked for it unfixed.
            const fixedConsumer = this.highestDiagnosed(fixedImports, path, moved.diagnosticPositionsByPath);
            const line = fixedConsumer ? attachedCommentStart(fixedConsumer.startLine, classifications, headerEnd) : lineBelowHolders;
            extrasByLine.set(line, [...(extrasByLine.get(line) ?? []), path]);
        }

        // Every line the rebuilt block accounts for: the import statements
        // themselves, and the comment lines written above them, which are part
        // of the statement they annotate rather than of the body. A grounded
        // import is in neither list - its statement and its comments stay in
        // the body, where they already read correctly.
        const hoistedLines = new Set<number>();
        const commentsByPath = new Map<string, string[]>();
        for (const imp of hoistableImports) {
            for (let line = imp.startLine; line <= imp.endLine; line++) {
                hoistedLines.add(line);
            }

            const commentStart = attachedCommentStart(imp.startLine, classifications, headerEnd);
            if (commentStart === imp.startLine) {
                continue;
            }

            for (let line = commentStart; line < imp.startLine; line++) {
                hoistedLines.add(line);
            }
            // Deduplication keeps one statement for a repeated path, so its
            // comments are concatenated rather than replaced: writing only the
            // last one would delete text the author wrote.
            commentsByPath.set(imp.path, [...(commentsByPath.get(imp.path) ?? []), ...lines.slice(commentStart, imp.startLine)]);
        }

        const uniquePaths = Array.from(new Set(blockPaths));
        const formatted = this.formatter.groupAndFormatImports(uniquePaths, options.preferDotSyntax, options.sortAlphabetically, options.importGrouping);

        // Put each comment back above the statement it was written for,
        // wherever the sort has since placed that statement. Keying on the
        // formatted statement rather than on a position is what survives
        // grouping, which emits blank separators no path formats to.
        const commentsByStatement = new Map<string, string[]>();
        for (const [path, comments] of commentsByPath) {
            commentsByStatement.set(this.formatter.formatImportStatement(path, options.preferDotSyntax), comments);
        }
        // Both lookups key on the bare statement, so the trailing comment goes
        // on only once both have been read.
        const trailingByStatement = this.trailingCommentsByStatement(blockImports, options.preferDotSyntax);
        const block = formatted.flatMap((statement) => {
            const comments = commentsByStatement.get(statement);
            const line = this.withTrailingComment(statement, trailingByStatement);
            return comments ? [...comments, line] : [line];
        });

        // The rest is composed as splices over the original text, so a line
        // the rebuild does not touch comes back byte for byte - the contract
        // buildPreservedContent keeps, stated once in spliceLines.
        const splices: LineSplice[] = [];

        // Blank lines the removed imports would leave at the head of the body
        // are dropped; the gap after the block is normalized by
        // ensureEmptyLinesAfterImports afterwards. The walk stops where the
        // body's first content will sit: a grounded run, or the first
        // surviving non-blank line.
        const trimmedBlanks = new Set<number>();
        let firstBodyLine = -1;
        for (let index = headerEnd; index < lines.length; index++) {
            if (extrasByLine.has(index)) {
                firstBodyLine = index;
                break;
            }
            if (hoistedLines.has(index)) {
                continue;
            }
            if (lines[index].trim() === "") {
                trimmedBlanks.add(index);
                continue;
            }
            firstBodyLine = index;
            break;
        }
        const bodyRemains = firstBodyLine !== -1 || extrasByLine.size > 0;

        if (block.length > 0) {
            // The separator stands between the block and a body that follows;
            // with nothing below, the block just ends the file. No block, no
            // separator either - a blank line would stand where the block
            // would have been.
            splices.push({ start: headerEnd, endExclusive: headerEnd, newLines: bodyRemains ? [...block, ""] : block });
        }

        for (const line of [...hoistedLines, ...trimmedBlanks]) {
            splices.push({ start: line, endExclusive: line + 1, newLines: [] });
        }

        for (const [line, extraPathsAtLine] of extrasByLine) {
            // Grouping is a property of the block at the top, so a run written
            // between two body lines is emitted ungrouped: the separator a
            // strategy puts between its two groups would read as a gap in the
            // code around it.
            //
            // Written above the keyed line whether or not that line itself
            // survives the hoist: an insertion at the start of a removed range
            // lands before the removal.
            splices.push({ start: line, endExclusive: line, newLines: this.formatter.groupAndFormatImports(extraPathsAtLine, options.preferDotSyntax, options.sortAlphabetically, "none") });
        }

        return spliceLines(moved.text, splices, eol);
    }

    /**
     * Rebuilds the document's import block in a single atomic edit: existing
     * imports plus the given additional paths, deduplicated, grouped, sorted,
     * and written in the preferred syntax at the top of the file. Unlike
     * addImportsToDocument this reorganizes even when nothing new is added.
     */
    async organizeImports(document: vscode.TextDocument, additionalPaths: string[], diagnosticPositionsByPath: DiagnosticPositionsByPath = NO_DIAGNOSTIC_POSITIONS): Promise<EditOutcome> {
        return this.serialize(document, () => this.applyOrganizedImports(document, additionalPaths, diagnosticPositionsByPath));
    }

    /** organizeImports, without the wait for the writes ahead of it. */
    private async applyOrganizedImports(document: vscode.TextDocument, additionalPaths: string[], diagnosticPositionsByPath: DiagnosticPositionsByPath): Promise<EditOutcome> {
        const config = settingsFor(document.uri);
        const preferDotSyntax = config.get<string>("behavior.importSyntax", "curly") === "dot";
        const sortAlphabetically = config.get<boolean>("behavior.sortImportsAlphabetically", true);
        const importGrouping = config.get<string>("behavior.importGrouping", "none");

        const text = document.getText();
        const organized = this.buildOrganizedContent(
            text,
            additionalPaths,
            {
                preferDotSyntax,
                sortAlphabetically,
                importGrouping,
                fallbackEol: documentEol(document),
            },
            diagnosticPositionsByPath,
        );

        if (organized === null) {
            logger.debug("ImportDocumentEditor", "No import changes needed by organize");
            return "applied";
        }

        return this.applyRebuiltText(document, text, organized, additionalPaths, {
            unchanged: "No import changes needed by organize",
            refuse: "Refusing to organize imports",
            applied: "Organized imports in document",
            failed: "Failed to organize imports",
            errored: "Error organizing imports",
        });
    }

    /**
     * The edits that would give the file the configured number of empty lines
     * after its import block, or an empty array when it already has them.
     *
     * Kept separate from applying them because the save path participates in
     * the save with these edits (see the onWillSaveTextDocument listener in
     * extension.ts) rather than editing the document afterwards, which would
     * leave the tab dirty the moment it was saved.
     */
    computeEmptyLinesAfterImportsEdits(document: vscode.TextDocument): vscode.TextEdit[] {
        const config = settingsFor(document.uri);
        const emptyLinesAfterImports = config.get<number>("behavior.emptyLinesAfterImports", 1);

        // A negative value means "leave the file's own spacing alone";
        // package.json declares -1 for it. Without this return the negative
        // difference below deletes real code.
        if (emptyLinesAfterImports < 0) {
            logger.debug("ImportDocumentEditor", `Preserving the existing spacing (emptyLinesAfterImports is ${emptyLinesAfterImports})`);
            return [];
        }

        // A line count has to be a whole number: the difference below is taken
        // against a count of real lines, and `repeat` truncates a fractional
        // count to nothing, so a stored 1.5 would ask for an edit that changes
        // nothing on every save and never converge. package.json declares this
        // an integer, but a hand-edited settings.json still reaches here.
        // Must round after the negative return above, not before: -0.4 rounds
        // to 0, which would take the opt-out's meaning away from it.
        const targetEmptyLines = Math.round(emptyLinesAfterImports);

        logger.debug("ImportDocumentEditor", `Ensuring ${targetEmptyLines} empty lines after imports`);

        const text = document.getText();
        const eol = resolveEol(document, text);
        const lines = text.split(LINE_SPLIT);

        // Find the last file-level import (module imports only: not local-scope
        // using, and not module-scoped imports inside module bodies). An import
        // that opens a comment over the lines below it - a `<#` block opener or
        // a `<#>` marker - is skipped as well: those lines are that comment's
        // body, so adjusting spacing there would insert or remove lines inside
        // the user's comment rather than after the import block.
        const scannedImports = rewritableImports(scanModuleImports(lines));
        const lastImportLine = scannedImports.length > 0 ? scannedImports[scannedImports.length - 1].endLine : -1;

        if (lastImportLine === -1 || lastImportLine === lines.length - 1) {
            logger.debug("ImportDocumentEditor", "No imports found or file ends with imports, skipping spacing adjustment");
            return [];
        }

        let existingEmptyLines = 0;
        for (let i = lastImportLine + 1; i < lines.length; i++) {
            if (lines[i].trim() === "") {
                existingEmptyLines++;
            } else {
                break;
            }
        }

        let hasContentAfterImports = false;
        for (let i = lastImportLine + 1; i < lines.length; i++) {
            if (lines[i].trim() !== "") {
                hasContentAfterImports = true;
                break;
            }
        }

        // The setting is spacing between the block and the code below it, so a
        // file trailing nothing but blank lines has no gap to size and keeps
        // whatever it has.
        if (!hasContentAfterImports) {
            logger.debug("ImportDocumentEditor", "No content after imports, skipping spacing adjustment");
            return [];
        }

        const lineDifference = targetEmptyLines - existingEmptyLines;

        if (lineDifference === 0) {
            logger.debug("ImportDocumentEditor", `Already has ${targetEmptyLines} empty lines after imports`);
            return [];
        }

        if (lineDifference > 0) {
            const newLines = eol.repeat(lineDifference);
            const insertPosition = new vscode.Position(lastImportLine + 1, 0);
            logger.info("ImportDocumentEditor", `Adding ${lineDifference} empty lines after imports`);
            return [vscode.TextEdit.insert(insertPosition, newLines)];
        }

        const linesToRemove = Math.abs(lineDifference);
        const startLine = lastImportLine + 1;
        const endLine = Math.min(startLine + linesToRemove, lines.length);
        const range = new vscode.Range(new vscode.Position(startLine, 0), new vscode.Position(endLine, 0));
        logger.info("ImportDocumentEditor", `Removing ${linesToRemove} empty lines after imports`);
        return [vscode.TextEdit.delete(range)];
    }

    /**
     * Applies the spacing edits to the document. Used by the paths that already
     * hold the document open and edit it - adding imports and organizing them.
     * The save path uses computeEmptyLinesAfterImportsEdits instead.
     */
    async ensureEmptyLinesAfterImports(document: vscode.TextDocument): Promise<boolean> {
        return this.serialize(document, () => this.applyEmptyLinesAfterImports(document));
    }

    /**
     * ensureEmptyLinesAfterImports, without the wait for the writes ahead of
     * it. This is the one the writers call on their own result: they are
     * already the write at the head of the queue, so waiting would deadlock.
     */
    private async applyEmptyLinesAfterImports(document: vscode.TextDocument): Promise<boolean> {
        const edits = this.computeEmptyLinesAfterImportsEdits(document);

        if (edits.length === 0) {
            return true;
        }

        const edit = new vscode.WorkspaceEdit();
        edit.set(document.uri, edits);

        return this.applyEdit(edit, {
            applied: "Successfully adjusted spacing after imports",
            failed: "Failed to adjust spacing",
            errored: "Error adjusting spacing",
        });
    }
}
