/**
 * The one lexer for Verse comments, strings and indentation. Every reader of Verse
 * source takes these facts from here, so that two readers cannot disagree. No VS
 * Code dependencies.
 *
 * The rules are the compiler's (`VerseGrammar.h`):
 *
 * - `<#>` opens an indented comment: the rest of its line, and every line below
 * that is indented past it. Test for it before `<#`. Inside a comment or a literal
 * it is plain text.
 * - `<# ... #>` nests, and opens a comment inside a string literal too.
 * - `#` comments out the rest of its line, but is content inside a literal.
 * - A `<#` in the text of a `#` or `<#>` comment opens a block that can run on
 * below. When that block closes, the interrupted comment goes on to the end of that
 * line.
 * - `{ ... }` in a `"` string is an interpolation: ordinary code, which can hold
 * strings and comments and can span lines. The string itself cannot.
 * - A `'` directly after an identifier character opens that identifier's quoted
 * suffix. Anywhere else it opens a char literal.
 */

function isIdentifierChar(character: string | undefined): boolean {
    return character !== undefined && /[A-Za-z0-9_]/.test(character);
}

/**
 * Whether the frame holds text to mask: every literal except a quoted suffix, which
 * is part of its identifier.
 */
function isMaskedLiteral(frame: LexFrame | undefined): boolean {
    return frame?.kind === "literal" && frame.quote !== "suffix";
}

/** What one line leaves behind for the line below it. */
export interface LexState {
    /** Block-comment nesting depth the line starts at. */
    depth: number;
    /** Indentation of the `<#>` marker whose body the line is inside, or null outside one. */
    markerIndent: number | null;
    /**
     * The literal and interpolation frames open where the line starts, innermost
     * last. Take it from the {@link LexedLine.openFrames} of the line above, or
     * leave it empty to read every line from code scope.
     */
    openFrames: LexFrame[];
    /**
     * The line comment that a block comment opened in its text has interrupted, or
     * null. Its text resumes where the depth returns to 0.
     */
    lineComment: OpenLineComment | null;
}

/** A `#` or `<#>` comment that a block comment opened in its text carries below its own line. */
export interface OpenLineComment {
    /** Whether the end of the comment opens a `<#>` marker body. */
    opensMarker: boolean;
}

/** One literal or interpolation open at a point in a line. */
export type LexFrame =
    /**
     * `suffix` is an identifier's quoted segment, as in `Economy.Shop'Loc'`. It is
     * never masked: without it the path names a different module.
     */
    | { kind: "literal"; quote: '"' | "suffix" | "char" }
    /**
     * `braces` counts the plain `{ }` blocks open inside the interpolation, so that
     * the `}` of a map or a block does not close it.
     */
    | { kind: "interpolation"; braces: number };

/** How one line of a document reads, and what it leaves for the line below it. */
export interface LexedLine {
    /**
     * Block-comment nesting depth at the start of the line. Above 0, the line
     * starts inside a `<# ... #>`.
     */
    depthBefore: number;
    /** Block-comment nesting depth the next line starts at. */
    depth: number;
    /** Indentation of the open `<#>` marker for the next line, or null. */
    markerIndent: number | null;
    /**
     * Whether the line sits in the body of a `<#>` opened above it. Such a line is
     * still lexed, because a block comment opened in it outlives the body.
     */
    insideIndentedComment: boolean;
    /**
     * Whether a `<#>` marker's body begins below this line. When a block comment
     * opened in the marker's tail, this is the line that closes the block and not
     * the marker's own.
     */
    opensIndentedComment: boolean;
    /** Whether the line carries any text outside a comment. */
    hasCode: boolean;
    /**
     * Whether the line ended inside a literal or an interpolation. True of both, so
     * read `openFrames` to know what the next line starts in.
     */
    endedOpen: boolean;
    /**
     * The frames the next line starts inside, innermost last. Only an open
     * interpolation carries over. An unterminated string does not, so one stray
     * quote cannot blank the rest of the file.
     */
    openFrames: LexFrame[];
    /**
     * The line comment the next line starts inside, or null. Seed
     * {@link LexState.lineComment} from this.
     */
    lineComment: OpenLineComment | null;
    /**
     * Index of the first comment opener in the original line, -1 without one, and 0
     * when the line starts inside a comment.
     *
     * Split a line here only when `depthBefore` is 0. A line that starts inside a
     * comment can close it and carry code after it.
     */
    commentStart: number;
    /**
     * The line's text with every comment removed and nothing put in its place, so a
     * token that a comment splits, `us<##>ing { /A }`, joins again.
     */
    codeWithoutComments: string;
    /**
     * `codeWithoutComments` with the contents of every `"` string and char literal
     * replaced by spaces. Read paths from this one: a `using` written inside a
     * string is data, and one that counts as imported makes a rewrite delete the
     * real statement.
     *
     * Spaces, so that the text on the two sides of a literal does not join into a
     * new token.
     */
    codeOutsideLiterals: string;
    /**
     * The line with every comment, `"` string and char literal replaced by spaces,
     * at its original length, so an offset into it addresses the original text. A
     * quoted suffix stays, and cannot hold a brace or a quote.
     */
    masked: string;
}

/**
 * Reads one line, given what the lines above it left open.
 *
 * What to do with a line that ends inside an unterminated literal is the caller's
 * choice, reported by `endedOpen`. A masker must blank such text, so that it is not
 * edited as a declaration. An import scanner must keep it, because a `using` it
 * misses can be deleted.
 *
 * @param line one line, with no line terminator; a trailing `\r` is harmless.
 * @param trackLiterals false reads every `#` as a comment opener, for a caller that
 * lexes an `endedOpen` line again.
 */
export function lexVerseLine(line: string, state: LexState, trackLiterals: boolean = true): LexedLine {
    const depthBefore = state.depth;
    const indent = indentOf(line, 0);
    const blank = line.trim().length === 0;

    // A body ends at the first non-blank line that is not indented past its marker.
    // Inside a block comment it cannot end: a line there has no indentation of its
    // own.
    let markerIndent = state.markerIndent;
    if (markerIndent !== null && depthBefore === 0 && !blank && indent <= markerIndent) {
        markerIndent = null;
    }
    // A block comment opened above outranks a marker body: only its `#>` ends the
    // region.
    const insideIndentedComment = markerIndent !== null && depthBefore === 0;

    let nesting = depthBefore;
    let hasCode = false;
    let codeWithoutComments = "";
    let codeOutsideLiterals = "";
    let masked = "";
    // The line comment open at this point. Its text can still open a block comment.
    let lineComment = state.lineComment;
    let commentStart = depthBefore > 0 || insideIndentedComment ? 0 : -1;
    let i = 0;

    // What is open at this point, innermost last. A block comment inside a string
    // does not end the string: `"a<#c#>#b"` is `"a#b"`. The frames are copied,
    // because this line changes them and the caller's state must stay as it was.
    const open: LexFrame[] = trackLiterals ? state.openFrames.map((frame) => ({ ...frame })) : [];

    const commentChar = (): void => {
        masked += " ";
    };

    const opensComment = (): void => {
        if (commentStart === -1) {
            commentStart = i;
        }
    };

    // Both resume when a block comment opened inside them closes, so they ask for
    // the depth here and not for the one at the start of the line.
    const inLineComment = (): boolean => lineComment !== null && nesting === 0;
    const inMarkerBody = (): boolean => markerIndent !== null && nesting === 0;

    while (i < line.length) {
        // Comment text is scanned and not skipped, because a `<#` in it opens a
        // block that outlives the region.
        if (nesting > 0 || inMarkerBody() || inLineComment()) {
            if (line.startsWith("<#>", i)) {
                // Plain text here. Tested before `<#`, or its first two characters
                // open a block that never closes.
                commentChar();
                commentChar();
                commentChar();
                i += 3;
                continue;
            }
            if (line.startsWith("<#", i) || line.startsWith("#>", i)) {
                nesting = line[i] === "<" ? nesting + 1 : Math.max(0, nesting - 1);
                commentChar();
                commentChar();
                i += 2;
                continue;
            }
            commentChar();
            i += 1;
            continue;
        }

        const innermost = trackLiterals ? open[open.length - 1] : undefined;

        if (line.startsWith("<#>", i)) {
            if (innermost?.kind === "literal") {
                // Plain text inside a literal, taken whole so that the `<#` test
                // below does not read its first two characters as a block opener.
                const marker = line.slice(i, i + 3);
                const spaced = isMaskedLiteral(innermost);
                codeWithoutComments += marker;
                codeOutsideLiterals += spaced ? "   " : marker;
                masked += spaced ? "   " : marker;
                hasCode = true;
                i += 3;
                continue;
            }

            // The rest of the line is comment text but is still lexed: a `<#` in it
            // opens a block, and the marker's body then starts only below that
            // block.
            lineComment = { opensMarker: true };
            opensComment();
            commentChar();
            commentChar();
            commentChar();
            i += 3;
            continue;
        }

        // A `#` in an interpolation opens a comment, and one in a literal is
        // content. The rest of the line is still lexed, because a `<#` in it opens
        // a block. The `#` is taken first, so the `#>` of an unopened block closes
        // nothing.
        if (line[i] === "#" && innermost?.kind !== "literal") {
            lineComment = { opensMarker: false };
            opensComment();
            commentChar();
            i += 1;
            continue;
        }

        if (line.startsWith("<#", i)) {
            nesting += 1;
            opensComment();
            commentChar();
            commentChar();
            i += 2;
            continue;
        }

        if (innermost?.kind === "literal") {
            // An escape is one unit, so that `\"` does not close the string and
            // `\{` does not open an interpolation. A quoted suffix has no escapes.
            if (line[i] === "\\" && innermost.quote !== "suffix") {
                const unit = line.slice(i, i + 2);
                codeWithoutComments += unit;
                codeOutsideLiterals += " ".repeat(unit.length);
                masked += " ".repeat(unit.length);
                i += 2;
                continue;
            }

            const closes = innermost.quote === '"' ? line[i] === '"' : line[i] === "'";
            if (closes) {
                open.pop();
            } else if (line[i] === "{" && innermost.quote === '"') {
                // Only a `"` string interpolates.
                open.push({ kind: "interpolation", braces: 0 });
            }
        } else if (trackLiterals) {
            if (line[i] === '"') {
                open.push({ kind: "literal", quote: '"' });
            } else if (line[i] === "'") {
                open.push({ kind: "literal", quote: isIdentifierChar(line[i - 1]) ? "suffix" : "char" });
            } else if (innermost?.kind === "interpolation") {
                if (line[i] === "{") {
                    innermost.braces += 1;
                } else if (line[i] === "}") {
                    if (innermost.braces > 0) {
                        innermost.braces -= 1;
                    } else {
                        open.pop();
                    }
                }
            }
        }

        if (!/\s/.test(line[i])) {
            hasCode = true;
        }
        codeWithoutComments += line[i];

        // `codeOutsideLiterals` keeps the opening quote, so that a reader can see
        // where a literal began. `masked` blanks both delimiters.
        const wasInMaskedLiteral = isMaskedLiteral(innermost);
        const isInMaskedLiteral = isMaskedLiteral(open[open.length - 1]);
        codeOutsideLiterals += wasInMaskedLiteral ? " " : line[i];
        masked += wasInMaskedLiteral || isInMaskedLiteral ? " " : line[i];
        i += 1;
    }

    // A line comment ends with its line, unless a block opened in its text is still
    // open.
    const heldOpen = lineComment !== null && nesting > 0;
    // The body's indentation is that of the line where the marker's tail ends,
    // which a block in the tail can move below the marker.
    const opensIndentedComment = lineComment !== null && lineComment.opensMarker && !heldOpen;

    return {
        depthBefore,
        depth: nesting,
        markerIndent: opensIndentedComment ? indent : markerIndent,
        insideIndentedComment,
        opensIndentedComment,
        hasCode,
        endedOpen: open.length > 0,
        openFrames: open[open.length - 1]?.kind === "interpolation" ? open : [],
        lineComment: heldOpen ? lineComment : null,
        commentStart,
        codeWithoutComments,
        codeOutsideLiterals,
        masked,
    };
}

/**
 * Leading whitespace width from an offset into the text, with a tab counted as four
 * spaces.
 *
 * The only width model: two that differ would end one `<#>` body on two different
 * lines. The compiler compares the whitespace itself, and rejects each file where
 * that gives another answer.
 */
export function indentOf(content: string, lineStart: number): number {
    let width = 0;
    for (let i = lineStart; i < content.length; i++) {
        if (content[i] === " ") {
            width += 1;
        } else if (content[i] === "\t") {
            width += 4;
        } else {
            break;
        }
    }
    return width;
}
