import * as fs from "fs";
import * as path from "path";
import { ImportDocumentEditor } from "../ImportDocumentEditor";
import { ImportFormatter } from "../ImportFormatter";
import { detectEol } from "../lineEndings";
import { minimalSplice, spliceLines } from "../textSplices";
import * as vscode from "vscode";

describe("detectEol", () => {
    it("returns null for a text with no line break", () => {
        expect(detectEol("code()")).toBeNull();
    });

    it("detects LF", () => {
        expect(detectEol("a\nb\n")).toBe("\n");
    });

    it("detects CRLF", () => {
        expect(detectEol("a\r\nb\r\n")).toBe("\r\n");
    });

    it("takes the dominant ending in a mixed text", () => {
        expect(detectEol("a\r\nb\r\nc\n")).toBe("\r\n");
        expect(detectEol("a\nb\nc\r\n")).toBe("\n");
    });

    it("prefers LF on a tie", () => {
        expect(detectEol("a\r\nb\n")).toBe("\n");
    });
});

describe("spliceLines", () => {
    const text = "a\nb\nc\nd";

    it("returns the text unchanged with no splices", () => {
        expect(spliceLines(text, [], "\n")).toBe("a\nb\nc\nd");
    });

    it("replaces a range", () => {
        expect(spliceLines(text, [{ start: 1, endExclusive: 3, newLines: ["B"] }], "\n")).toBe("a\nB\nd");
    });

    it("inserts above the line equal bounds name", () => {
        expect(spliceLines(text, [{ start: 2, endExclusive: 2, newLines: ["X"] }], "\n")).toBe("a\nb\nX\nc\nd");
    });

    it("appends past the last line by opening with a break and closing without one", () => {
        expect(spliceLines(text, [{ start: 4, endExclusive: 4, newLines: ["X"] }], "\n")).toBe("a\nb\nc\nd\nX");
    });

    it("replaces a block ending the document with a trailing break after it", () => {
        expect(spliceLines(text, [{ start: 2, endExclusive: 4, newLines: ["C"] }], "\n")).toBe("a\nb\nC\n");
    });

    it("applies splices by position whatever order they arrive in", () => {
        const splices = [
            { start: 3, endExclusive: 4, newLines: ["D"] },
            { start: 0, endExclusive: 1, newLines: ["A"] },
        ];
        expect(spliceLines(text, splices, "\n")).toBe("A\nb\nc\nD\n");
    });

    it("puts an insertion at the start of a replaced range first", () => {
        const splices = [
            { start: 1, endExclusive: 3, newLines: ["B"] },
            { start: 1, endExclusive: 1, newLines: ["X"] },
        ];
        expect(spliceLines(text, splices, "\n")).toBe("a\nX\nB\nd");
    });

    it("keeps two insertions at one line in their given order", () => {
        const splices = [
            { start: 2, endExclusive: 2, newLines: ["X"] },
            { start: 2, endExclusive: 2, newLines: ["Y"] },
        ];
        expect(spliceLines(text, splices, "\n")).toBe("a\nb\nX\nY\nc\nd");
    });

    it("keeps the exact ending of every line it does not touch", () => {
        const mixed = "a\r\nb\nc\r\nd\n";
        expect(spliceLines(mixed, [{ start: 1, endExclusive: 2, newLines: ["B"] }], "\n")).toBe("a\r\nB\nc\r\nd\n");
    });

    it("writes only the spliced-in lines with the given ending", () => {
        const crlf = "a\r\nb\r\n";
        expect(spliceLines(crlf, [{ start: 1, endExclusive: 1, newLines: ["X"] }], "\r\n")).toBe("a\r\nX\r\nb\r\n");
    });

    it("refuses overlapping splices", () => {
        const splices = [
            { start: 0, endExclusive: 2, newLines: ["A"] },
            { start: 1, endExclusive: 3, newLines: ["B"] },
        ];
        expect(spliceLines(text, splices, "\n")).toBeNull();
    });

    it("refuses a splice reaching past the lines", () => {
        expect(spliceLines(text, [{ start: 3, endExclusive: 5, newLines: [] }], "\n")).toBeNull();
    });

    it("refuses inverted bounds", () => {
        expect(spliceLines(text, [{ start: 2, endExclusive: 1, newLines: [] }], "\n")).toBeNull();
    });
});

describe("minimalSplice", () => {
    const apply = (before: string, after: string): string => {
        const splice = minimalSplice(before, after);
        if (splice === null) {
            return before;
        }
        return before.slice(0, splice.start) + splice.newText + before.slice(splice.end);
    };

    it("returns null for identical texts", () => {
        expect(minimalSplice("a\nb\n", "a\nb\n")).toBeNull();
    });

    it("replaces one changed line on line boundaries", () => {
        const splice = minimalSplice("a\nold\nc\n", "a\nnew\nc\n")!;
        expect(splice).toEqual({ start: 2, end: 6, newText: "new\n" });
    });

    it("inserts a line without touching its neighbours", () => {
        const splice = minimalSplice("a\nc\n", "a\nb\nc\n")!;
        expect(splice).toEqual({ start: 2, end: 2, newText: "b\n" });
    });

    it("inserts at the top of a file sharing no prefix", () => {
        const splice = minimalSplice("code()", "using { /A }\ncode()")!;
        expect(splice).toEqual({ start: 0, end: 0, newText: "using { /A }\n" });
    });

    it("appends to a document with no trailing newline without inventing one", () => {
        expect(apply("using { /A }\ncode()", "using { /A }\nusing { /B }\ncode()")).toBe("using { /A }\nusing { /B }\ncode()");
    });

    it("replaces to the end when the last line changes and has no newline", () => {
        const splice = minimalSplice("a\ncode(1)", "a\ncode(2)")!;
        expect(splice).toEqual({ start: 2, end: 9, newText: "code(2)" });
    });

    it("deletes a run of lines", () => {
        const splice = minimalSplice("a\nx\ny\nb\n", "a\nb\n")!;
        expect(splice).toEqual({ start: 2, end: 6, newText: "" });
    });

    it("covers the whole text when nothing is shared", () => {
        const splice = minimalSplice("x\ny\n", "p\nq\n")!;
        expect(splice.start).toBe(0);
        expect(splice.end).toBe(4);
        expect(splice.newText).toBe("p\nq\n");
    });

    it("never splits a CRLF pair", () => {
        const splice = minimalSplice("a\r\nold\r\nc\r\n", "a\r\nnew\r\nc\r\n")!;
        expect(splice).toEqual({ start: 3, end: 8, newText: "new\r\n" });
    });

    it("produces an edit for an ending-only normalization", () => {
        expect(apply("a\r\nb\n", "a\nb\n")).toBe("a\nb\n");
    });

    it("inserts into an empty text", () => {
        const splice = minimalSplice("", "using { /A }\n")!;
        expect(splice).toEqual({ start: 0, end: 0, newText: "using { /A }\n" });
    });

    it("round-trips a scattered multi-hunk change as one line-aligned range", () => {
        const before = "h\nusing { /A }\nbody\nusing { /B }\ntail\n";
        const after = "h\nusing { /A }\nusing { /B }\nbody\ntail\n";
        expect(apply(before, after)).toBe(after);
        const splice = minimalSplice(before, after)!;
        expect(before.slice(0, splice.start).endsWith("\n") || splice.start === 0).toBe(true);
    });
});

describe("ImportDocumentEditor.buildOrganizedContent", () => {
    let editor: ImportDocumentEditor;

    const curlyNoSort = {
        preferDotSyntax: false,
        sortAlphabetically: false,
        importGrouping: "none",
    };
    const curlySorted = { ...curlyNoSort, sortAlphabetically: true };

    beforeEach(() => {
        editor = new ImportDocumentEditor(new ImportFormatter());
    });

    it("returns null when there are no imports and nothing to add", () => {
        expect(editor.buildOrganizedContent("foo := 1\nbar := 2", [], curlyNoSort)).toBeNull();
    });

    it("keeps the stray endings of a mixed-ending file outside the rebuilt block", () => {
        const input = "using { /M }\nusing { /Z }\n\ncode()\r\nmore()\nlast()\n";
        expect(editor.buildOrganizedContent(input, ["/A"], curlySorted)).toBe("using { /A }\nusing { /M }\nusing { /Z }\n\ncode()\r\nmore()\nlast()\n");
    });

    it("keeps the final break of a comment-only file the block appends past", () => {
        const input = "# note\n# more\n";
        expect(editor.buildOrganizedContent(input, ["/New"], curlySorted)).toBe("# note\n# more\n\nusing { /New }\n");
    });

    it("keeps the break a hoisted last line carried into it", () => {
        const input = "code()\nusing { /A }";
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe("using { /A }\n\ncode()\n");
    });

    it("consolidates existing imports at the top with one blank line before code", () => {
        const input = "using { /A }\nusing { /B }\ncode()";
        expect(editor.buildOrganizedContent(input, [], curlyNoSort)).toBe("using { /A }\nusing { /B }\n\ncode()");
    });

    it("deduplicates repeated imports", () => {
        const input = "using { /A }\nusing { /A }\ncode()";
        expect(editor.buildOrganizedContent(input, [], curlyNoSort)).toBe("using { /A }\n\ncode()");
    });

    // A path in string text is no import, so it does not make the real one redundant.
    it("keeps an import whose path a string literal elsewhere in the file names", () => {
        const input = 'using { /A }\nusing { /B }\nHint := "using { /A }"\ncode()';
        expect(editor.buildOrganizedContent(input, [], curlyNoSort)).toBe('using { /A }\nusing { /B }\n\nHint := "using { /A }"\ncode()');
    });

    it("keeps an import a literal on another import's line names", () => {
        const input = 'using { /A }\nusing { /B }; Hint := "using { /A }"\ncode()';
        expect(editor.buildOrganizedContent(input, [], curlyNoSort)).toContain("using { /A }");
    });

    // `Foo'Bar'` is one name, and names another module than `Foo`.
    it("keeps an import a quoted path suffix on another line truncates to", () => {
        const input = "using { /Verse.org/Random }\nX := 1; using. /Verse.org/Random'Loc'\ncode()";
        expect(editor.buildOrganizedContent(input, [], curlyNoSort)).toContain("using { /Verse.org/Random }");
    });

    it("sorts alphabetically when enabled", () => {
        const input = "using { /Zebra }\nusing { /Apple }\ncode()";
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe("using { /Apple }\nusing { /Zebra }\n\ncode()");
    });

    it("preserves original order when sorting is disabled", () => {
        const input = "using { /Zebra }\nusing { /Apple }\ncode()";
        expect(editor.buildOrganizedContent(input, [], curlyNoSort)).toBe("using { /Zebra }\nusing { /Apple }\n\ncode()");
    });

    // The commented-out import opens the file, so it is the header and stays on top.
    it("leaves a commented-out import in the body instead of resurrecting it", () => {
        const input = "<#\nusing { /Old/Path }\n#>\nusing { /Verse.org/Simulation }\n\ncode()";
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(input);
    });

    it("leaves a commented-out import below the block inert when it is not the header", () => {
        const input = "using { /Verse.org/Simulation }\n\n<#\nusing { /Old/Path }\n#>\n\ncode()";
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(input);
    });

    it("returns null when the only import in the text is inside a block comment", () => {
        expect(editor.buildOrganizedContent("<#\nusing { /Old/Path }\n#>\n\ncode()", [], curlyNoSort)).toBeNull();
    });

    // The `<#` opens the comment below, so a move of the line would turn that comment
    // into code.
    it("leaves an import whose line opens a block comment where it is", () => {
        const input = ["using { /A } <# disabled below", "using { /Old/Path }", "#>", "using { /B }", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { /B }", "", "using { /A } <# disabled below", "using { /Old/Path }", "#>", "", "code()"].join("\n"));
    });

    it("reproduces a document with an anchored import exactly, so organize can skip the edit", () => {
        const input = ["using { /B }", "", "using { /A } <# disabled below", "using { /Old/Path }", "#>", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(input);
    });

    it("returns null when the only import is anchored and nothing is added", () => {
        const input = ["using { /A } <# disabled below", "using { /Old/Path }", "#>", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBeNull();
    });

    it("does not write a second copy of a path an anchored import already provides", () => {
        const input = ["using { /A } <# disabled below", "using { /Old/Path }", "#>", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, ["/A"], curlySorted)).toBeNull();
    });

    // Module imports have file scope, so an anchored one makes a live import of the same
    // path redundant.
    it("drops a live import of a path an anchored <#> import already provides", () => {
        const input = ["using { /A } <#> why this is here", "    it brings the module into scope", "using { /A }", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { /A } <#> why this is here", "    it brings the module into scope", "code()"].join("\n"));
    });

    it("drops a live import of a path an anchored <# import already provides", () => {
        const input = ["using { /A } <# disabled below", "using { /Old/Path }", "#>", "using { /A }", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { /A } <# disabled below", "using { /Old/Path }", "#>", "code()"].join("\n"));
    });

    it("still organizes the other imports when one of them duplicates an anchored path", () => {
        const input = ["using { /A } <#> why this is here", "    it brings the module into scope", "using { /A }", "using { /B }", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { /B }", "", "using { /A } <#> why this is here", "    it brings the module into scope", "code()"].join("\n"));
    });

    // One path cannot rebuild a line that holds two. Null leaves the document untouched.
    it("leaves a using: pair opened after a semicolon alone", () => {
        const input = ["using { /X }; using:", "    Economy.Shop", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBeNull();
    });

    it("organizes the other imports around a using: pair opened after a semicolon", () => {
        const input = ["using { /X }; using:", "    Economy.Shop", "using { /B }", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { /X }; using:", "    Economy.Shop", "using { /B }", "", "code()"].join("\n"));
    });

    it("does not write a second copy of a path such a pair already provides", () => {
        const input = ["using { /X }; using:", "    Economy.Shop", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, ["/X"], curlySorted)).toBeNull();
        expect(editor.buildOrganizedContent(input, ["Economy.Shop"], curlySorted)).toBeNull();
    });

    it("withholds a movable duplicate of a path a pair after a definition provides", () => {
        const input = ["using { /Verse.org/Random }", "X := 1; using:", "    /Verse.org/Random", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["X := 1; using:", "    /Verse.org/Random", "code()"].join("\n"));
    });

    it("leaves a using: pair alone when a comment trails the opener", () => {
        const input = ["using { /X }; using: # note", "    Economy.Shop", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBeNull();
    });

    it("keeps a comment written inside an indented pair", () => {
        const input = ["using { /B }", "using:", "    # note", "    /A", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { /B }", "", "using:", "    # note", "    /A", "", "code()"].join("\n"));
    });

    it("leaves the line alone when such a using: opens no indented path", () => {
        const input = ["using { /X }; using:", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBeNull();
    });

    // The two lines of a pair must stay adjacent, also where the path is not one that
    // isModuleImport knows.
    it("writes a new relative import below a pair whose path the content rule declines", () => {
        const input = ["using { /A }; using:", "    Foo'Loc'", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, ["Gadgets.Tools"], curlyNoSort)).toBe(["using { /A }; using:", "    Foo'Loc'", "using { Gadgets.Tools }", "code()"].join("\n"));
    });

    it("writes a new relative import below a pair a definition-headed line opens", () => {
        const input = ["X := 1; using { /A }; using:", "    Foo'Loc'", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, ["Gadgets.Tools"], curlyNoSort)).toBe(["X := 1; using { /A }; using:", "    Foo'Loc'", "using { Gadgets.Tools }", "code()"].join("\n"));
    });

    // The compiler takes the path from the first line of code below the opener.
    it("writes a new relative import below a pair holding a blank line", () => {
        const input = ["X := 1; using { /A }; using:", "", "    Foo'Loc'", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, ["Gadgets.Tools"], curlyNoSort)).toBe(["X := 1; using { /A }; using:", "", "    Foo'Loc'", "using { Gadgets.Tools }", "code()"].join("\n"));
    });

    // A comment does not end an indented block at any indentation.
    it("writes a new relative import below a pair holding a comment at column 0", () => {
        const input = ["X := 1; using { /A }; using:", "# note", "    Foo'Loc'", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, ["Gadgets.Tools"], curlyNoSort)).toBe(["X := 1; using { /A }; using:", "# note", "    Foo'Loc'", "using { Gadgets.Tools }", "code()"].join("\n"));
    });

    it("writes a new relative import below a pair whose opener also opens a comment", () => {
        const input = ["using { /A }; using: <#", "note #>", "    /B", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, ["Gadgets.Tools"], curlyNoSort)).toBe(["using { /A }; using: <#", "note #>", "    /B", "using { Gadgets.Tools }", "code()"].join("\n"));
    });

    it("writes a new relative import below a pair whose opener opens a comment over several lines", () => {
        const input = ["X := 1; using { /A }; using: <#", "note", "#>", "    /B", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, ["Gadgets.Tools"], curlyNoSort)).toBe(["X := 1; using { /A }; using: <#", "note", "#>", "    /B", "using { Gadgets.Tools }", "code()"].join("\n"));
    });

    it("writes a new relative import below a comment the pair's path line opens", () => {
        const input = ["X := 1; using { /A }; using:", "    Foo'Loc' <#", "note", "#>", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, ["Gadgets.Tools"], curlyNoSort)).toBe(
            ["X := 1; using { /A }; using:", "    Foo'Loc' <#", "note", "#>", "using { Gadgets.Tools }", "code()"].join("\n"),
        );
    });

    // A statement at column 0 above the body would cut it off from its opener.
    it("writes a new relative import below the body a pinned line opens, not into it", () => {
        const input = ["using { /A }; M := module:", "    Body<public>():int = 1", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, ["Gadgets.Tools"], curlyNoSort)).toBe(["using { /A }; M := module:", "    Body<public>():int = 1", "using { Gadgets.Tools }", "code()"].join("\n"));
    });

    it("writes it below a comment trailing that body rather than between the two", () => {
        const input = ["using { /A }; M := module:", "    Body<public>():int = 1", "    # what the module is for", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, ["Gadgets.Tools"], curlyNoSort)).toBe(
            ["using { /A }; M := module:", "    Body<public>():int = 1", "    # what the module is for", "using { Gadgets.Tools }", "code()"].join("\n"),
        );
    });

    it("writes it below a body holding a pair of its own", () => {
        const input = ["using { /A }; M := module:", "    using:", "        Features", "    Body<public>():int = 1", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, ["Gadgets.Tools"], curlyNoSort)).toBe(
            ["using { /A }; M := module:", "    using:", "        Features", "    Body<public>():int = 1", "using { Gadgets.Tools }", "code()"].join("\n"),
        );
    });

    // In the comment, the scan would not see the new import, and the next compile would
    // add it again.
    it("does not write a newly added relative import into an unclosed opener that ends the buffer", () => {
        const input = ["code()", "using { /A } <#"].join("\n");
        expect(editor.buildOrganizedContent(input, ["Gadgets.Tools"], curlySorted)).toBe(["using { Gadgets.Tools }", "", "code()", "using { /A } <#"].join("\n"));
    });

    it("writes it below a body's trailing comment even where a blank line separates the two", () => {
        const input = ["using { /A }; M := module:", "    Body<public>():int = 1", "", "    # what the module is for", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, ["Gadgets.Tools"], curlyNoSort)).toBe(
            ["using { /A }; M := module:", "    Body<public>():int = 1", "", "    # what the module is for", "using { Gadgets.Tools }", "code()"].join("\n"),
        );
    });

    it("stops the span at a column-0 comment below the body", () => {
        const input = ["using { /A }; M := module:", "    Body<public>():int = 1", "# what the code below does", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, ["Gadgets.Tools"], curlyNoSort)).toBe(
            ["using { /A }; M := module:", "    Body<public>():int = 1", "using { Gadgets.Tools }", "# what the code below does", "code()"].join("\n"),
        );
    });

    it("does not write it into the comment body an unclosed opener runs over", () => {
        const input = ["code()", "using { /A } <# note", "more note"].join("\n");
        expect(editor.buildOrganizedContent(input, ["Gadgets.Tools"], curlySorted)).toBe(["using { Gadgets.Tools }", "", "code()", "using { /A } <# note", "more note"].join("\n"));
    });

    it("writes below a pinned provider when the lowest pinned import opens an unclosed comment", () => {
        const input = ["using { Features }; X := 1", "code()", "using { /B } <# note"].join("\n");
        expect(editor.buildOrganizedContent(input, ["Features.Shop"], curlySorted)).toBe(["using { Features }; X := 1", "using { Features.Shop }", "code()", "using { /B } <# note"].join("\n"));
    });

    it("leaves a line carrying two statements alone", () => {
        const input = ["using { /X }; using { Economy.Shop }", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBeNull();
    });

    it("organizes the other imports around a line carrying two statements", () => {
        const input = ["using { /X }; using { Economy.Shop }", "using { /B }", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { /X }; using { Economy.Shop }", "using { /B }", "", "code()"].join("\n"));
    });

    it("does not write a second copy of a path such a line already provides", () => {
        const input = ["using { /X }; using { Economy.Shop }", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, ["/X"], curlySorted)).toBeNull();
        expect(editor.buildOrganizedContent(input, ["Economy.Shop"], curlySorted)).toBeNull();
    });

    it("leaves a line that writes a definition after its import alone", () => {
        const input = ["using { /X }; MyVal := 5", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBeNull();
    });

    it("organizes the other imports around a line that writes a definition after its import", () => {
        const input = ["using { /X }; MyVal := 5", "using { /B }", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { /B }", "", "using { /X }; MyVal := 5", "", "code()"].join("\n"));
    });

    it("does not write a second copy of a path such a line already provides, next to a definition", () => {
        const input = ["using { /X }; MyVal := 5", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, ["/X"], curlySorted)).toBeNull();
    });

    // The dotted style has no closing character, so only the `;` ends the path.
    it("leaves a line that writes a definition after its dotted import alone", () => {
        const input = ["using. /X; MyVal := 5", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBeNull();
    });

    it("organizes the other imports around a line that writes a definition after its dotted import", () => {
        const input = ["using. /X; MyVal := 5", "using { /B }", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { /B }", "", "using. /X; MyVal := 5", "", "code()"].join("\n"));
    });

    it("does not write a second copy of a path a dotted statement provides beside another", () => {
        const input = ["using. /X; using { Economy.Shop }", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, ["/X"], curlySorted)).toBeNull();
        expect(editor.buildOrganizedContent(input, ["Economy.Shop"], curlySorted)).toBeNull();
    });

    it("does not write a second copy of a bare path a dotted statement provides beside a definition", () => {
        const input = ["using. Features; MyVal := 5", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, ["Features"], curlySorted)).toBeNull();
    });

    it("leaves a line that writes a definition after its bare dotted import alone", () => {
        const input = ["using. Features; MyVal := 5", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBeNull();
    });

    it("organizes an import whose path holds the word using", () => {
        const input = ["using { /Verse.org/Simulation }", "using { Housing.Data }", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { /Verse.org/Simulation }", "using { Housing.Data }", "", "code()"].join("\n"));
    });

    // The anchored line stays below the block, and a relative `using` resolves only
    // through the ones above it. So a duplicate goes only from a file whose paths are all
    // absolute.
    it("keeps a duplicate when a dotted import could resolve against it", () => {
        const input = ["using { /A } <#> note", "    body", "using { /A }", "using { Economy.Shop }", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { /A }", "", "using { /A } <#> note", "    body", "using { Economy.Shop }", "code()"].join("\n"));
    });

    it("keeps a duplicate of a bare anchored path when its dotted consumer is in the block", () => {
        const input = ["using { Features }", "using { Economy.Shop }", "using { Features } <#> note", "    body", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { Features }", "using { Economy.Shop }", "", "using { Features } <#> note", "    body", "code()"].join("\n"));
    });

    it("keeps a duplicate when the consumer is itself anchored above the provider", () => {
        const input = ["using { Features }", "using { Economy.Shop } <#> note", "    body", "using { Features } <#> other", "    other body", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(
            ["using { Features }", "", "using { Economy.Shop } <#> note", "    body", "using { Features } <#> other", "    other body", "code()"].join("\n"),
        );
    });

    it("keeps a duplicate when a using behind comment trivia could resolve against it", () => {
        const input = ["<# note #> using { Economy.Shop }", "using { /A }", "using { /A } <#> anchor", "    body", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["<# note #> using { Economy.Shop }", "using { /A }", "using { /A } <#> anchor", "    body", "code()"].join("\n"));
    });

    // A `#` in a string literal opens no comment, so the `using` after it is code.
    it("keeps a duplicate when a using behind a string literal could resolve against it", () => {
        const input = ['X := "a#b"; using { Economy.Shop }', "using { /A }", "using { /A } <#> anchor", "    body", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(['X := "a#b"; using { Economy.Shop }', "using { /A }", "using { /A } <#> anchor", "    body", "code()"].join("\n"));
    });

    // scanModuleImports does not report an indented `using`, so the check reads the whole
    // file.
    it("keeps a duplicate when only a module-body dotted import could resolve against it", () => {
        const input = ["using { /A }", "MyModule := module:", "    using { Economy.Shop }", "using { /A } <#> note", "    body", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(
            ["using { /A }", "", "MyModule := module:", "    using { Economy.Shop }", "using { /A } <#> note", "    body", "code()"].join("\n"),
        );
    });

    it("keeps a duplicate when only a module-body bare import could resolve against it", () => {
        const input = ["using { /A }", "MyModule := module:", "    using { Features }", "using { /A } <#> note", "    body", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(
            ["using { /A }", "", "MyModule := module:", "    using { Features }", "using { /A } <#> note", "    body", "code()"].join("\n"),
        );
    });

    it("keeps a duplicate when a module-body bare import is written as an indented pair", () => {
        const input = ["using { /A }", "MyModule := module:", "    using:", "        Features", "using { /A } <#> note", "    body", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(
            ["using { /A }", "", "MyModule := module:", "    using:", "        Features", "using { /A } <#> note", "    body", "code()"].join("\n"),
        );
    });

    it("keeps a duplicate of a bare anchored path even when every other import is absolute", () => {
        const input = ["using { Features } <#> note", "    body", "using { Features }", "using { /A }", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { Features }", "", "using { Features } <#> note", "    body", "using { /A }", "code()"].join("\n"));
    });

    // Only the enclosing construct tells a module body from a function body, so a
    // local-scope `using` counts as relative too.
    it("keeps a duplicate when a function body holds a local-scope using", () => {
        const input = ["using { /A } <#> note", "    body", "using { /A }", "F():void =", "    using { LocalVar }", "    code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { /A }", "", "using { /A } <#> note", "    body", "F():void =", "    using { LocalVar }", "    code()"].join("\n"));
    });

    it("drops a duplicate when the only non-absolute import is commented out", () => {
        const input = ["using { /A } <#> note", "    using { Economy.Shop }", "using { /A }", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { /A } <#> note", "    using { Economy.Shop }", "code()"].join("\n"));
    });

    it("drops the comments written for a duplicate along with the duplicate", () => {
        const input = ["using { /A } <#> why this is here", "    it brings the module into scope", "# needed for the timer", "using { /A } # and here too", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { /A } <#> why this is here", "    it brings the module into scope", "code()"].join("\n"));
    });

    it("drops a whole comment run written for a duplicate, not just its last line", () => {
        const input = ["using { /A } <#> why this is here", "    it brings the module into scope", "# the first line", "# the second line", "using { /A }", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { /A } <#> why this is here", "    it brings the module into scope", "code()"].join("\n"));
    });

    it("keeps an anchored indented pair intact instead of normalizing it to one line", () => {
        const input = ["using:", "    /A <# disabled below", "using { /Old/Path }", "#>", "using { /B }", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { /B }", "", "using:", "    /A <# disabled below", "using { /Old/Path }", "#>", "", "code()"].join("\n"));
    });

    // The body of a `<#>` comment is the lines indented below it, so a move of the marker
    // would strand them.
    it("leaves an import whose line carries an indented comment marker where it is", () => {
        const input = ["using { /A } <#> why this is here", "    it brings the module into scope", "using { /B }", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { /B }", "", "using { /A } <#> why this is here", "    it brings the module into scope", "code()"].join("\n"));
    });

    it("returns null when the only import carries an indented comment marker", () => {
        const input = ["using { /A } <#> why this is here", "    it brings the module into scope", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBeNull();
    });

    describe("moving an import above the import that needs it", () => {
        const organize = (input: string, asked: Record<string, number>, options = curlyNoSort): string | null =>
            editor.buildOrganizedContent(input, Object.keys(asked), options, new Map(Object.entries(asked).map(([path, line]) => [path, [{ line, character: 8 }]])));

        it("moves the import directly above the one with the error", () => {
            expect(organize("using { Random }\nusing { /Verse.org }\n\ncode()\n", { "/Verse.org": 0 })).toBe("using { /Verse.org }\nusing { Random }\n\ncode()\n");
        });

        it.each([curlyNoSort, curlySorted])("keeps the place of every other import (%o)", (options) => {
            const input = "using { /B }\nusing { first }\nusing { Random }\nusing { /A }\nusing { last }\nusing { /Verse.org }\n\ncode()\n";
            expect(organize(input, { "/Verse.org": 2 }, options)).toBe("using { /B }\nusing { first }\nusing { /Verse.org }\nusing { Random }\nusing { /A }\nusing { last }\n\ncode()\n");
        });

        it("moves nothing in a file with no error", () => {
            const input = "using { Random }\nusing { /Verse.org }\n\ncode()\n";
            expect(editor.buildOrganizedContent(input, [], curlyNoSort)).toBe(input);
        });

        it("adds a path that the file does not import", () => {
            expect(organize("using { Random }\nusing { /A }\n\ncode()\n", { "/Verse.org": 0 })).toBe("using { /Verse.org }\nusing { Random }\nusing { /A }\n\ncode()\n");
        });

        it("moves nothing when the path is already imported above the error", () => {
            const input = "using { /Verse.org }\nusing { Random }\nusing { /A }\n\ncode()\n";
            expect(organize(input, { "/Verse.org": 1 })).toBe(input);
        });

        it("moves nothing for an error below the imports", () => {
            const input = "using { Random }\nusing { /Verse.org }\n\ncode()\n";
            expect(organize(input, { "/Verse.org": 3 })).toBe(input);
        });

        it("moves two imports that the same line needs", () => {
            expect(organize("using { Random }\nusing { /B }\nusing { /A }\n\ncode()\n", { "/A": 0, "/B": 0 })).toMatch(/^(using \{ \/[AB] \}\n){2}using \{ Random \}\n\ncode\(\)\n$/);
        });

        it("moves the comment that is attached to the import", () => {
            expect(organize("using { /A }\nusing { Random }\n# the root module\nusing { /Verse.org }\n\ncode()\n", { "/Verse.org": 1 })).toBe(
                "using { /A }\n# the root module\nusing { /Verse.org }\nusing { Random }\n\ncode()\n",
            );
        });

        it("keeps each comment on its import when two moved imports are sorted", () => {
            expect(organize("using { Random }\n# for B\nusing { /B }\n# for A\nusing { /A }\n\ncode()\n", { "/A": 0, "/B": 0 }, curlySorted)).toBe(
                "# for A\nusing { /A }\n# for B\nusing { /B }\nusing { Random }\n\ncode()\n",
            );
        });

        it("moves no relative import, which can need an import that it would pass", () => {
            const input = "using { Random }\nusing { /Proj }\nusing { Foo }\n\ncode()\n";
            expect(organize(input, { Foo: 0 })).toBe(input);
        });

        it("moves an import on a last line with no line break", () => {
            expect(organize("using { Random }\r\nusing { /Verse.org }", { "/Verse.org": 0 })).toMatch(/^using \{ \/Verse\.org \}\r\nusing \{ Random \}(\r\n)?$/);
        });

        it("moves an import above one that is pinned to its line", () => {
            const input = "using { Random } <#> why this is here\n    it rolls\nusing { /Verse.org }\n\ncode()\n";
            expect(organize(input, { "/Verse.org": 0 })).toMatch(/^using \{ \/Verse\.org \}\n+using \{ Random \} <#> why this is here\n    it rolls\n/);
        });

        it("keeps an import that is pinned to its line", () => {
            const input = "using { Random }\nusing { /Verse.org } <#> why this is here\n    it is the root\ncode()\n";
            expect(organize(input, { "/Verse.org": 0 })).toContain("using { /Verse.org } <#> why this is here\n    it is the root\n");
        });

        it("writes no import into the body of a module", () => {
            const input = "m := module:\n    using { Random }\n    code()\nusing { /Verse.org }\n";
            expect(organize(input, { "/Verse.org": 1 })).toBe(editor.buildOrganizedContent(input, ["/Verse.org"], curlyNoSort));
        });
    });

    describe("hoisting past an import pinned to its line", () => {
        it("leaves a dotted consumer below the pinned import opening a block comment over it", () => {
            const input = ["using { Features } <# note", "using { Old }", "#>", "using { Economy.Other }", "", "code()"].join("\n");
            expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(input);
        });

        // An absolute import brings the modules inside its module into scope, so a bare
        // path can resolve through it.
        it("leaves a bare consumer below the pinned import carrying an indented comment marker", () => {
            const input = ["using { /A } <#> pinned", "    note", "using { Features }", "code()"].join("\n");
            expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(input);
        });

        it("leaves a dotted consumer below the pinned import sharing its span with another statement", () => {
            const input = ["using { Features }; using:", "    Economy.Shop", "using { Economy.Other }", "code()"].join("\n");
            expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(input);
        });

        it("writes an added consumer below the pinned provider instead of into the block", () => {
            const input = ["using { Features } <#> note", "    body", "code()"].join("\n");
            expect(editor.buildOrganizedContent(input, ["Economy.Other"], curlySorted)).toBe(["using { Features } <#> note", "    body", "using { Economy.Other }", "code()"].join("\n"));
        });

        // No diagnostic shows that the pinned import is the consumer, so it can be the
        // provider.
        it("writes an added bare consumer below a pinned dotted import", () => {
            const input = ["using { Economy.Shop } <#> note", "    body", "code()"].join("\n");
            expect(editor.buildOrganizedContent(input, ["Features"], curlySorted)).toBe(["using { Economy.Shop } <#> note", "    body", "using { Features }", "code()"].join("\n"));
        });

        it("writes an added bare provider above a pinned dotted import the diagnostic reports on", () => {
            const input = ["using { Economy.Shop } <#> note", "    body", "code()"].join("\n");

            expect(editor.buildOrganizedContent(input, ["Features"], curlySorted, new Map([["Features", [{ line: 0, character: 0 }]]]))).toBe(
                ["using { Features }", "using { Economy.Shop } <#> note", "    body", "code()"].join("\n"),
            );
        });

        it("leaves an added bare consumer below a pinned dotted import when the diagnostic points elsewhere", () => {
            const input = ["using { Economy.Shop } <#> note", "    body", "code()"].join("\n");

            expect(editor.buildOrganizedContent(input, ["Features"], curlySorted, new Map([["Features", [{ line: 2, character: 0 }]]]))).toBe(
                ["using { Economy.Shop } <#> note", "    body", "using { Features }", "code()"].join("\n"),
            );
        });

        // Column 24 is in `MyVal := 5`.
        it("leaves an added bare consumer below a pinned import when the diagnostic is about the statement beside it", () => {
            const input = ["using { Economy.Shop }; MyVal := 5", "code()"].join("\n");

            expect(editor.buildOrganizedContent(input, ["Features"], curlySorted, new Map([["Features", [{ line: 0, character: 24 }]]]))).toBe(
                ["using { Economy.Shop }; MyVal := 5", "using { Features }", "code()"].join("\n"),
            );
        });

        it("still writes the provider above a shared-line consumer the diagnostic reports inside", () => {
            const input = ["using { Economy.Shop }; MyVal := 5", "code()"].join("\n");

            expect(editor.buildOrganizedContent(input, ["Features"], curlySorted, new Map([["Features", [{ line: 0, character: 8 }]]]))).toBe(
                ["using { Features }", "using { Economy.Shop }; MyVal := 5", "code()"].join("\n"),
            );
        });

        // Column 0 is in `X := 1`, and the `using:` starts at column 8.
        it("leaves an added bare consumer below a pinned pair when the diagnostic is about the statement beside its opener", () => {
            const input = ["X := 1; using:", "    Economy.Shop", "code()"].join("\n");

            expect(editor.buildOrganizedContent(input, ["Features"], curlySorted, new Map([["Features", [{ line: 0, character: 0 }]]]))).toBe(
                ["X := 1; using:", "    Economy.Shop", "using { Features }", "code()"].join("\n"),
            );
        });

        it("still writes the provider above a pinned pair the diagnostic reports on its opener", () => {
            const input = ["X := 1; using:", "    Economy.Shop", "code()"].join("\n");

            expect(editor.buildOrganizedContent(input, ["Features"], curlySorted, new Map([["Features", [{ line: 0, character: 8 }]]]))).toBe(
                ["using { Features }", "X := 1; using:", "    Economy.Shop", "code()"].join("\n"),
            );
        });

        // The path ends at column 16, exclusive.
        it("is not drawn above an import by a diagnostic starting exactly at the end of a pair's path", () => {
            const input = ["X := 1; using:", "    Economy.Shop", "code()"].join("\n");

            expect(editor.buildOrganizedContent(input, ["Features"], curlySorted, new Map([["Features", [{ line: 1, character: 16 }]]]))).toBe(
                ["X := 1; using:", "    Economy.Shop", "using { Features }", "code()"].join("\n"),
            );
        });

        it("still writes the provider above a pair the diagnostic reports on a comment line inside it", () => {
            const input = ["X := 1; using:", "    # note", "    Economy.Shop", "code()"].join("\n");

            expect(editor.buildOrganizedContent(input, ["Features"], curlySorted, new Map([["Features", [{ line: 1, character: 4 }]]]))).toBe(
                ["using { Features }", "X := 1; using:", "    # note", "    Economy.Shop", "code()"].join("\n"),
            );
        });

        // The block goes above the pinned line, so the absolute imports cannot join it.
        // An import that keeps its line is not sorted either.
        it("leaves the absolute imports below a relative one on their side of it", () => {
            const input = ["using { Features } <#> note", "    body", "using { Economy.Other }", "using { /Zebra }", "using { /Apple }", "code()"].join("\n");
            expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(input);
        });

        it("does not move an absolute import above the relative one written before it", () => {
            const input = ["using { Features }", "using { /Zebra }", "using { /A }; X := 1", "code()"].join("\n");
            expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { Features }", "using { /Zebra }", "", "using { /A }; X := 1", "code()"].join("\n"));
        });

        // A diagnostic can be older than the import that fixes it.
        it("does not write an additional path the file already imports below a pinned line", () => {
            const input = ["using { Features }", "using { /A }; X := 1", "code()"].join("\n");
            expect(editor.buildOrganizedContent(input, ["Features"], curlySorted)).toBe(["using { Features }", "", "using { /A }; X := 1", "code()"].join("\n"));
        });

        it("writes a repeated additional path below the pinned provider once", () => {
            const input = ["using { Features } <#> note", "    body", "code()"].join("\n");
            expect(editor.buildOrganizedContent(input, ["Economy.Other", "Economy.Other"], curlySorted)).toBe(
                ["using { Features } <#> note", "    body", "using { Economy.Other }", "code()"].join("\n"),
            );
        });

        it("keeps a dotted import above the bare one below it when no import is pinned", () => {
            const input = ["using { Economy.Other }", "using { Features }", "code()"].join("\n");
            expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { Economy.Other }", "using { Features }", "", "code()"].join("\n"));
        });
    });

    it("keeps the comment trailing an import when the block is rebuilt around it", () => {
        const input = ["using { /Zebra } # network only", "using { /Apple }", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { /Apple }", "using { /Zebra } # network only", "", "code()"].join("\n"));
    });

    it("keeps the trailing comment of an import written in any of the three styles", () => {
        expect(editor.buildOrganizedContent("using { /B } # braced\nusing { /A }\ncode()", [], curlySorted)).toBe(["using { /A }", "using { /B } # braced", "", "code()"].join("\n"));
        expect(editor.buildOrganizedContent("using. /B # dotted\nusing { /A }\ncode()", [], curlySorted)).toBe(["using { /A }", "using { /B } # dotted", "", "code()"].join("\n"));
        expect(editor.buildOrganizedContent("using:\n    /B # indented\nusing { /A }\ncode()", [], curlySorted)).toBe(["using { /A }", "using { /B } # indented", "", "code()"].join("\n"));
    });

    it("keeps a trailing block comment that closes on its own line", () => {
        const input = ["using { /Zebra } <# network only #>", "using { /Apple }", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { /Apple }", "using { /Zebra } <# network only #>", "", "code()"].join("\n"));
    });

    it("reproduces a document whose imports carry trailing comments, so organize can skip the edit", () => {
        const input = ["using { /Apple }", "using { /Zebra } # network only", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(input);
    });

    it("keeps the trailing comment with its own import when another is added above it", () => {
        const input = ["using { /Zebra } # network only", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, ["/Apple"], curlySorted)).toBe(["using { /Apple }", "using { /Zebra } # network only", "", "code()"].join("\n"));
    });

    it("keeps both comments when a duplicated path is deduplicated to one statement", () => {
        // A `#` comment runs to the end of the line, so the two still read as one
        // comment.
        const input = ["using { /A } # first", "using { /A } # second", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { /A } # first # second", "", "code()"].join("\n"));
    });

    it("does not sort an unclosed block opener up over the imports it would swallow", () => {
        const input = ["using { /Zebra }", "using { /Apple } <#"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { /Zebra }", "", "using { /Apple } <#"].join("\n"));
    });

    it("does not write a newly added import under an unclosed opener that ends the buffer", () => {
        const input = ["code()", "using { /A } <#"].join("\n");
        expect(editor.buildOrganizedContent(input, ["/B"], curlySorted)).toBe(["using { /B }", "", "code()", "using { /A } <#"].join("\n"));
    });

    it("keeps a file header comment above the rebuilt import block", () => {
        const input = "# Copyright 2026 MyGame\n# Licensed MIT\n\nusing { /Verse.org/Simulation }\n\ncode()";
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(input);
    });

    it("keeps a comment written directly above the only import attached to it", () => {
        const input = "# Devices for the shop\nusing { /Fortnite.com/Devices }\n\ncode()";
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(input);
    });

    it("keeps the header above a block it also sorts", () => {
        const input = "# Copyright 2026 MyGame\n\nusing { /Zebra }\nusing { /Apple }\ncode()";
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe("# Copyright 2026 MyGame\n\nusing { /Apple }\nusing { /Zebra }\n\ncode()");
    });

    it("keeps a comment above the interior import it annotates", () => {
        const input = ["using { /Apple }", "# talks to the shop service", "using { /Zebra }", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(input);
    });

    it("keeps a comment attached to its import when that import sorts upward", () => {
        const input = ["using { /Zebra }", "# talks to the shop service", "using { /Apple }", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["# talks to the shop service", "using { /Apple }", "using { /Zebra }", "", "code()"].join("\n"));
    });

    it("hoists a comment along with the import it annotates from below the code", () => {
        const input = ["code_before()", "# needed for the timer", "using { /A }", "code_after()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlyNoSort)).toBe(["# needed for the timer", "using { /A }", "", "code_before()", "code_after()"].join("\n"));
    });

    it("leaves a comment separated from an import by a blank line in the body", () => {
        const input = ["using { /A }", "# loose note about what follows", "", "using { /B }", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { /A }", "using { /B }", "", "# loose note about what follows", "", "code()"].join("\n"));
    });

    it("moves a whole block comment with the import below it", () => {
        const input = ["using { /B }", "<# why /A is needed", "the long version #>", "using { /A }", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["<# why /A is needed", "the long version #>", "using { /A }", "using { /B }", "", "code()"].join("\n"));
    });

    // A header and a comment on the first import look the same. Read as a header, a
    // licence cannot move into the block.
    it("treats a comment on line 0 as the header, not as the first import's annotation", () => {
        const input = ["# devices for the shop", "using { /Fortnite.com/Devices }", "using { /Fortnite.com/Characters }", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["# devices for the shop", "using { /Fortnite.com/Characters }", "using { /Fortnite.com/Devices }", "", "code()"].join("\n"));
    });

    it("attaches a comment below the header to its own import", () => {
        const input = ["# Copyright 2026 MyGame", "", "using { /Fortnite.com/Characters }", "# devices for the shop", "using { /Fortnite.com/Devices }", "", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(input);
    });

    it("never splits an indented comment from its marker", () => {
        const input = ["<#> Copyright 2026 MyGame", "    all rights reserved", "using { /B }", "using { /A }", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["<#> Copyright 2026 MyGame", "    all rights reserved", "using { /A }", "using { /B }", "", "code()"].join("\n"));
    });

    it("keeps an indented comment header above the block when a blank line follows it", () => {
        const input = ["<#> Copyright 2026 MyGame", "    all rights reserved", "", "using { /B }", "using { /A }", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["<#> Copyright 2026 MyGame", "    all rights reserved", "", "using { /A }", "using { /B }", "", "code()"].join("\n"));
    });

    it("leaves an indented comment whole when a blank line inside it breaks the run above an import", () => {
        const input = ["<#> Notes", "    the first paragraph", "", "    the second paragraph", "using { /A }", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["<#> Notes", "    the first paragraph", "", "    the second paragraph", "using { /A }", "", "code()"].join("\n"));
    });

    it("does not keep a leading run of blank lines as a header", () => {
        expect(editor.buildOrganizedContent("\n\nusing { /A }\ncode()", [], curlySorted)).toBe("using { /A }\n\ncode()");
        expect(editor.buildOrganizedContent("", ["/A"], curlySorted)).toBe("using { /A }\n");
    });

    it("keeps a CRLF header above the rebuilt block", () => {
        const input = "# Copyright 2026 MyGame\r\n\r\nusing { /B }\r\nusing { /A }\r\ncode()\r\n";
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe("# Copyright 2026 MyGame\r\n\r\nusing { /A }\r\nusing { /B }\r\n\r\ncode()\r\n");
    });

    it("puts an added path into the block under the header rather than above it", () => {
        const input = "# Copyright 2026 MyGame\n\nusing { /Existing }\n\ncode()";
        expect(editor.buildOrganizedContent(input, ["/Added"], curlySorted)).toBe("# Copyright 2026 MyGame\n\nusing { /Added }\nusing { /Existing }\n\ncode()");
    });

    it("writes an added path above an unclosed opener that opens the file", () => {
        const input = ["<# note", "still note"].join("\n");
        expect(editor.buildOrganizedContent(input, ["/B"], curlySorted)).toBe(["using { /B }", "", "<# note", "still note"].join("\n"));
    });

    it("writes an added relative path above an unclosed opener that opens the file", () => {
        const input = ["<# note", "still note"].join("\n");
        expect(editor.buildOrganizedContent(input, ["Gadgets.Tools"], curlySorted)).toBe(["using { Gadgets.Tools }", "", "<# note", "still note"].join("\n"));
    });

    it("keeps a closed header above the import when an unclosed opener follows it", () => {
        const input = ["# Copyright 2026 MyGame", "<# unclosed", "more"].join("\n");
        expect(editor.buildOrganizedContent(input, ["/B"], curlySorted)).toBe(["# Copyright 2026 MyGame", "using { /B }", "", "<# unclosed", "more"].join("\n"));
    });

    it("steps back only to the opener that never closes, not to one that did", () => {
        const input = ["<# a", "b #>", "<# unclosed"].join("\n");
        expect(editor.buildOrganizedContent(input, ["/B"], curlySorted)).toBe(["<# a", "b #>", "using { /B }", "", "<# unclosed"].join("\n"));
    });

    it("still writes below a header of entirely closed comment", () => {
        const input = ["<# note #>", "# more"].join("\n");
        expect(editor.buildOrganizedContent(input, ["/B"], curlySorted)).toBe(["<# note #>", "# more", "using { /B }"].join("\n"));
    });

    it("still writes below an indented comment whose body ends the buffer", () => {
        const input = ["<#> note", "    body"].join("\n");
        expect(editor.buildOrganizedContent(input, ["/B"], curlySorted)).toBe(["<#> note", "    body", "using { /B }"].join("\n"));
    });

    it("writes the preferred dot syntax", () => {
        const input = "using { /A }\ncode()";
        expect(
            editor.buildOrganizedContent(input, [], {
                ...curlyNoSort,
                preferDotSyntax: true,
            }),
        ).toBe("using. /A\n\ncode()");
    });

    it("normalizes the indented using: pair into a single-line import", () => {
        const input = "using:\n    /A\ncode()";
        expect(editor.buildOrganizedContent(input, [], curlyNoSort)).toBe("using { /A }\n\ncode()");
    });

    it("hoists an import scattered below code up into the block", () => {
        const input = "code_before()\nusing { /A }\ncode_after()";
        expect(editor.buildOrganizedContent(input, [], curlyNoSort)).toBe("using { /A }\n\ncode_before()\ncode_after()");
    });

    it("merges additional paths with existing imports, deduped and sorted", () => {
        const input = "using { /Existing }\ncode()";
        expect(editor.buildOrganizedContent(input, ["/Added", "/Existing"], curlySorted)).toBe("using { /Added }\nusing { /Existing }\n\ncode()");
    });

    it("adds imports to a document that had none", () => {
        expect(editor.buildOrganizedContent("code()", ["/New"], curlyNoSort)).toBe("using { /New }\n\ncode()");
    });

    it("hoists a bare column-0 using into the block as a module import", () => {
        const input = "using { /A }\nusing { Features }\ncode()";
        expect(editor.buildOrganizedContent(input, [], curlyNoSort)).toBe("using { /A }\nusing { Features }\n\ncode()");
    });

    it("leaves a function-body local-scope using statement in the body", () => {
        const input = ["using { /A }", "F():void =", "    using { LocalVar }", "    code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlyNoSort)).toBe(["using { /A }", "", "F():void =", "    using { LocalVar }", "    code()"].join("\n"));
    });

    it("collapses extra blank lines left by removed top imports", () => {
        const input = "using { /A }\n\n\ncode()";
        expect(editor.buildOrganizedContent(input, [], curlyNoSort)).toBe("using { /A }\n\ncode()");
    });

    it("returns only the import block when the file is nothing but imports", () => {
        const input = "using { /B }\nusing { /A }";
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe("using { /A }\nusing { /B }\n");
    });

    it("ignores blank additional paths", () => {
        const input = "using { /A }\ncode()";
        expect(editor.buildOrganizedContent(input, ["", "   "], curlyNoSort)).toBe("using { /A }\n\ncode()");
    });

    it("keeps every relative import in input order, dotted and bare alike, never alphabetized", () => {
        const input = ["using { Economy.Shop }", "using { Zeta }", "using { Alpha }", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { Economy.Shop }", "using { Zeta }", "using { Alpha }", "", "code()"].join("\n"));
    });

    // Each import of the file can provide the first segment of the new path.
    it("writes an additional relative path below the relative imports the file already holds", () => {
        const input = ["using { Economy.Shop }", "using { Zeta }", "code()"].join("\n");
        expect(editor.buildOrganizedContent(input, ["Features"], curlySorted)).toBe(["using { Economy.Shop }", "using { Zeta }", "using { Features }", "", "code()"].join("\n"));
    });

    it("leaves a module-scoped using inside its module body", () => {
        const input = ["using { /Top }", "", "Utilities := module:", "    using { /Verse.org/Random }", "", "    GenerateId<public>():int = 1"].join("\n");
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(
            ["using { /Top }", "", "Utilities := module:", "    using { /Verse.org/Random }", "", "    GenerateId<public>():int = 1"].join("\n"),
        );
    });

    it("keeps CRLF endings when reorganizing a CRLF document", () => {
        const input = "using { /B }\r\nusing { /A }\r\ncode()\r\n";
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe("using { /A }\r\nusing { /B }\r\n\r\ncode()\r\n");
    });

    it("reproduces an already organized CRLF document exactly, so organize can skip the edit", () => {
        const input = "using { /A }\r\n\r\ncode()\r\n";
        expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(input);
    });

    it("keeps CRLF endings when adding a path to a CRLF document", () => {
        const input = "using { /Existing }\r\ncode()\r\n";
        expect(editor.buildOrganizedContent(input, ["/Added"], curlySorted)).toBe("using { /Added }\r\nusing { /Existing }\r\n\r\ncode()\r\n");
    });

    it("keeps CRLF endings for a CRLF file that is nothing but imports", () => {
        expect(editor.buildOrganizedContent("using { /B }\r\nusing { /A }", [], curlySorted)).toBe("using { /A }\r\nusing { /B }\r\n");
    });

    it("uses the fallback ending when the text has no line break to detect one from", () => {
        expect(editor.buildOrganizedContent("code()", ["/New"], { ...curlyNoSort, fallbackEol: "\r\n" })).toBe("using { /New }\r\n\r\ncode()");
    });

    it("still writes LF for an LF document even when the fallback is CRLF", () => {
        expect(editor.buildOrganizedContent("using { /A }\ncode()", [], { ...curlyNoSort, fallbackEol: "\r\n" })).toBe("using { /A }\n\ncode()");
    });

    describe("a file declaring module aliases", () => {
        it("leaves an alias between two imports in the body, written as it was", () => {
            const input = ["using { /Verse.org/Simulation }", "Utils := import(/MyGame/Utilities)", "using { /Fortnite.com/Devices }", "code()"].join("\n");
            expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(
                ["using { /Fortnite.com/Devices }", "using { /Verse.org/Simulation }", "", "Utils := import(/MyGame/Utilities)", "code()"].join("\n"),
            );
        });

        it("keeps the comment written above an alias with the alias", () => {
            const input = ["using { /A }", "", "# what Utils is for", "Utils := import(/MyGame/Utilities)", "using { /B }", "code()"].join("\n");
            expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { /A }", "using { /B }", "", "# what Utils is for", "Utils := import(/MyGame/Utilities)", "code()"].join("\n"));
        });

        // An alias brings no member of its module into scope, so the file still needs the
        // `using`.
        it("adds an import of a path the file only aliases", () => {
            const input = ["Utils := import(/MyGame/Utilities)", "code()"].join("\n");
            expect(editor.buildOrganizedContent(input, ["/MyGame/Utilities"], curlySorted)).toBe(["using { /MyGame/Utilities }", "", "Utils := import(/MyGame/Utilities)", "code()"].join("\n"));
        });

        // The compiler binds every alias before it resolves a `using`, so the order of
        // the two does not matter.
        it("hoists a using of an alias above the alias without touching either", () => {
            const input = ["Graphics := import(/MyGame/Systems/Graphics)", "using { Graphics }", "code()"].join("\n");
            expect(editor.buildOrganizedContent(input, [], curlySorted)).toBe(["using { Graphics }", "", "Graphics := import(/MyGame/Systems/Graphics)", "code()"].join("\n"));
        });
    });
});

interface RecordedOperation {
    kind: "insert" | "delete" | "replace";
    position?: { line: number; character: number };
    range?: { start: { line: number; character: number }; end: { line: number; character: number } };
    text?: string;
}

function fakeDocument(text: string, eol: number = vscode.EndOfLine.LF): vscode.TextDocument {
    const lines = text.split(/\r?\n/);
    return {
        uri: { toString: () => "file:///test.verse" },
        getText: () => text,
        eol,
        lineCount: lines.length,
        lineAt: (index: number) => ({ range: { end: new vscode.Position(index, lines[index].length) } }),
    } as unknown as vscode.TextDocument;
}

function appliedOperations(call: number): RecordedOperation[] {
    const applyEditMock = vscode.workspace.applyEdit as unknown as jest.Mock;
    const edit = applyEditMock.mock.calls[call][0] as { operations: RecordedOperation[] };
    return edit.operations;
}

/**
 * The document text that one applyEdit call gives. As in a WorkspaceEdit, ranges are
 * coordinates in `input`, and an insertion at the start of a replaced range goes first.
 */
const appliedText = (input: string, call = 0): string => {
    const lineStarts = [0];
    for (let i = 0; i < input.length; i++) {
        if (input[i] === "\n") {
            lineStarts.push(i + 1);
        }
    }
    const offsetAt = (position: { line: number; character: number }): number => {
        // VS Code clamps a line past the last to the end of the document.
        if (position.line >= lineStarts.length) {
            return input.length;
        }
        return Math.min(lineStarts[position.line] + position.character, input.length);
    };
    const spans = appliedOperations(call).map((op, index) => {
        if (op.kind === "insert") {
            const offset = offsetAt(op.position!);
            return { start: offset, end: offset, text: op.text ?? "", index };
        }
        return { start: offsetAt(op.range!.start), end: offsetAt(op.range!.end), text: op.kind === "replace" ? (op.text ?? "") : "", index };
    });
    spans.sort((a, b) => a.start - b.start || a.end - b.end || a.index - b.index);
    let result = input;
    for (let i = spans.length - 1; i >= 0; i--) {
        result = result.slice(0, spans[i].start) + spans[i].text + result.slice(spans[i].end);
    }
    return result;
};

describe("ImportDocumentEditor.addImportsToDocument", () => {
    let editor: ImportDocumentEditor;
    const applyEditMock = () => vscode.workspace.applyEdit as unknown as jest.Mock;

    /**
     * The positions argument of addImportsToDocument for one diagnostic. Character 0 is
     * in a clause that starts its line, and outside one written after a `;`.
     */
    const reportedOn = (statement: string, line: number, character = 0): ReadonlyMap<string, readonly { line: number; character: number }[]> => new Map([[statement, [{ line, character }]]]);

    beforeEach(() => {
        editor = new ImportDocumentEditor(new ImportFormatter());
        applyEditMock().mockClear();
    });

    it("consolidates an indented-style pair without losing its path or orphaning its line", async () => {
        (vscode.workspace.getConfiguration as jest.Mock).mockReturnValueOnce({
            get: jest.fn().mockImplementation((key: string, defaultValue?: unknown) => {
                if (key === "behavior.preserveImportLocations") {
                    return false;
                }
                return defaultValue;
            }),
            update: jest.fn().mockResolvedValue(undefined),
        });
        const input = ["using:", "    /Verse.org/Simulation", "", "hello := 1"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Fortnite.com/Devices }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe("using { /Fortnite.com/Devices }\nusing { /Verse.org/Simulation }\n\nhello := 1");
    });

    it("recognizes an import that already exists as an indented pair and makes no edit", async () => {
        const input = ["using:", "    /Verse.org/Simulation", "", "hello := 1"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Verse.org/Simulation }"]);

        expect(written).toBe(0);
        expect(applyEditMock()).not.toHaveBeenCalled();
    });

    it("counts only the imports the document does not have yet (#537)", async () => {
        const input = "using { /Verse.org/Simulation }\n\nhello := 1";

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Verse.org/Simulation }", "using { /Fortnite.com/Devices }"]);

        expect(written).toBe(1);
    });

    it("recognizes an import an indented pair provides across a blank line", async () => {
        const input = ["using:", "", "    /Verse.org/Simulation", "", "hello := 1"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Verse.org/Simulation }"]);

        expect(written).toBe(0);
        expect(applyEditMock()).not.toHaveBeenCalled();
    });

    it("recognizes an import an indented pair provides across a comment", async () => {
        const input = ["using:", "    # the path below", "    /Verse.org/Simulation", "", "hello := 1"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Verse.org/Simulation }"]);

        expect(written).toBe(0);
        expect(applyEditMock()).not.toHaveBeenCalled();
    });

    it("recognizes an import a braced clause provides across lines", async () => {
        const input = ["using{", "    /Verse.org/Simulation", "}", "", "hello := 1"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Verse.org/Simulation }"]);

        expect(written).toBe(0);
        expect(applyEditMock()).not.toHaveBeenCalled();
    });

    it("recognizes an import a braced clause opening on the line below provides", async () => {
        const input = ["using", "{", "    /Verse.org/Simulation", "}", "", "hello := 1"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Verse.org/Simulation }"]);

        expect(written).toBe(0);
        expect(applyEditMock()).not.toHaveBeenCalled();
    });

    // The comment opens the file, so it is the header.
    it("adds an import that exists only inside a block comment, below the comment", async () => {
        const input = ["<#", "using { /Fortnite.com/Devices }", "#>", "", "my_device := class(creative_device):", "    Button : button_device = button_device{}"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Fortnite.com/Devices }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe(
            "<#\nusing { /Fortnite.com/Devices }\n#>\n\nusing { /Fortnite.com/Devices }\n\nmy_device := class(creative_device):\n    Button : button_device = button_device{}",
        );
    });

    it("adds a new import without rebuilding an import line that opens a block comment", async () => {
        const input = ["using { /A } <# disabled below", "using { /Old/Path }", "#>", "", "code()"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Fortnite.com/Devices }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe("using { /A } <# disabled below\nusing { /Old/Path }\n#>\nusing { /Fortnite.com/Devices }\n\ncode()");
    });

    it("still counts an import whose line opens a block comment as already present", async () => {
        const input = ["using { /A } <# disabled below", "using { /Old/Path }", "#>", "", "code()"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /A }"]);

        expect(written).toBe(0);
        expect(applyEditMock()).not.toHaveBeenCalled();
    });

    it("dedupes a bare folder import that already exists at column 0 and makes no edit", async () => {
        const input = ["using { Features }", "", "hello := 1"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"]);

        expect(written).toBe(0);
        expect(applyEditMock()).not.toHaveBeenCalled();
    });

    it("counts a using written after a definition on its line as already present", async () => {
        const input = ["X := 1; using { /Verse.org/Random }", "", "code()"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Verse.org/Random }"]);

        expect(written).toBe(0);
        expect(applyEditMock()).not.toHaveBeenCalled();
    });

    it("counts the path below a using: opened after a definition as already present", async () => {
        const input = ["X := 1; using:", "    /Verse.org/Random", "", "code()"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Verse.org/Random }"]);

        expect(written).toBe(0);
        expect(applyEditMock()).not.toHaveBeenCalled();
    });

    it("leaves a module-scoped using inside its module body during consolidation", async () => {
        (vscode.workspace.getConfiguration as jest.Mock).mockReturnValueOnce({
            get: jest.fn().mockImplementation((key: string, defaultValue?: unknown) => {
                if (key === "behavior.preserveImportLocations") {
                    return false;
                }
                return defaultValue;
            }),
            update: jest.fn().mockResolvedValue(undefined),
        });
        const input = ["using { /Top }", "", "Utilities := module:", "    using { /Verse.org/Random }", "", "    GenerateId<public>():int = 1"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Fortnite.com/Devices }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe("using { /Fortnite.com/Devices }\nusing { /Top }\n\nUtilities := module:\n    using { /Verse.org/Random }\n\n    GenerateId<public>():int = 1");
    });

    it("leaves an existing import and its trailing comment as they are when a new one is added", async () => {
        const input = ["using { /Zebra } # network only", "", "hello := 1"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Apple }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe("using { /Zebra } # network only\nusing { /Apple }\n\nhello := 1");
    });

    it("keeps that comment when consolidating every import at the top", async () => {
        (vscode.workspace.getConfiguration as jest.Mock).mockReturnValueOnce({
            get: jest.fn().mockImplementation((key: string, defaultValue?: unknown) => {
                if (key === "behavior.preserveImportLocations") {
                    return false;
                }
                return defaultValue;
            }),
            update: jest.fn().mockResolvedValue(undefined),
        });
        const input = ["using { /Zebra } # network only", "", "hello := 1"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Apple }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe("using { /Apple }\nusing { /Zebra } # network only\n\nhello := 1");
    });

    it("does not add an import under an unclosed opener that ends the buffer", async () => {
        const input = ["hello := 1", "using { /A } <#"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /B }"]);

        expect(written).toBe(1);
        // The whole text, because "no `<#` above the new import" is also true of an edit
        // that writes nothing.
        expect(appliedText(input)).toBe("using { /B }\nhello := 1\nusing { /A } <#");
    });

    it("does not add a relative import into the body a pinned line opens", async () => {
        const input = ["using { /A }; M := module:", "    Body<public>():int = 1", "code()"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Gadgets.Tools }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe("using { /A }; M := module:\n    Body<public>():int = 1\nusing { Gadgets.Tools }\ncode()");
    });

    it("does not add a relative import under an unclosed opener that ends the buffer", async () => {
        const input = ["hello := 1", "using { /A } <#"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Gadgets.Tools }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe("using { Gadgets.Tools }\nhello := 1\nusing { /A } <#");
    });

    it("adds it below a comment trailing the body a blank line separates from it", async () => {
        const input = ["using { /A }; M := module:", "    Body<public>():int = 1", "", "    # what the module is for", "code()"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Gadgets.Tools }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe("using { /A }; M := module:\n    Body<public>():int = 1\n\n    # what the module is for\nusing { Gadgets.Tools }\ncode()");
    });

    it("adds below the last import that has a writable line below it", async () => {
        const input = ["using { Features }; X := 1", "code()", "using { /B } <# note"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features.Shop }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe("using { Features }; X := 1\nusing { Features.Shop }\ncode()\nusing { /B } <# note");
    });

    function mockConfig(overrides: Record<string, unknown>): void {
        (vscode.workspace.getConfiguration as jest.Mock).mockReturnValueOnce({
            get: jest.fn().mockImplementation((key: string, defaultValue?: unknown) => {
                if (key in overrides) {
                    return overrides[key];
                }
                return defaultValue;
            }),
            update: jest.fn().mockResolvedValue(undefined),
        });
    }

    it("preserve + digestFirst: adds below the last import and leaves the block ungrouped", async () => {
        mockConfig({
            "behavior.preserveImportLocations": true,
            "behavior.importGrouping": "digestFirst",
        });
        const header = ["# Header comment line 1", "# Header comment line 2", ""];
        const input = [...header, "using { /Verse.org/Simulation }", "using { /Fortnite.com/Devices }", "", "hello := 1"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Fortnite.com/Random }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe(
            "# Header comment line 1\n# Header comment line 2\n\nusing { /Verse.org/Simulation }\nusing { /Fortnite.com/Devices }\nusing { /Fortnite.com/Random }\n\nhello := 1",
        );
    });

    it("preserve + localFirst: adds below the last import and leaves the block ungrouped", async () => {
        mockConfig({
            "behavior.preserveImportLocations": true,
            "behavior.importGrouping": "localFirst",
        });
        const header = ["# Header comment line 1", "# Header comment line 2", ""];
        const input = [...header, "using { /Verse.org/Simulation }", "using { /Fortnite.com/Devices }", "", "hello := 1"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Fortnite.com/Random }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe(
            "# Header comment line 1\n# Header comment line 2\n\nusing { /Verse.org/Simulation }\nusing { /Fortnite.com/Devices }\nusing { /Fortnite.com/Random }\n\nhello := 1",
        );
    });

    it("preserve + localFirst: adds below a block that mixes digest and relative imports without regrouping it", async () => {
        mockConfig({
            "behavior.preserveImportLocations": true,
            "behavior.importGrouping": "localFirst",
        });
        const header = ["# Header comment line 1", "# Header comment line 2", ""];
        const input = [...header, "using { /Verse.org/Simulation }", "using { Economy.Shop }", "", "hello := 1"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe("# Header comment line 1\n# Header comment line 2\n\nusing { /Verse.org/Simulation }\nusing { Economy.Shop }\nusing { Features }\n\nhello := 1");
    });

    // Above a relative import, an absolute one can make its first segment ambiguous.
    it("preserve + localFirst: every new import goes below the last block, absolute ones first", async () => {
        mockConfig({
            "behavior.preserveImportLocations": true,
            "behavior.importGrouping": "localFirst",
        });
        const input = ["using { /mygame@fortnite.com/mygame/Utils }", "", "using { /Verse.org/Simulation }", "", "using { Economy.Shop }", "", "hello := 1"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /mygame@fortnite.com/mygame/Combat }", "using { Features }"]);

        expect(written).toBe(2);
        expect(appliedText(input)).toBe(
            "using { /mygame@fortnite.com/mygame/Utils }\n\nusing { /Verse.org/Simulation }\n\nusing { Economy.Shop }\nusing { /mygame@fortnite.com/mygame/Combat }\nusing { Features }\n\nhello := 1",
        );
    });

    it("preserve + digestFirst: a new bare local import lands after the dotted local import already in its block", async () => {
        mockConfig({
            "behavior.preserveImportLocations": true,
            "behavior.importGrouping": "digestFirst",
        });
        const header = ["# Header comment line 1", "# Header comment line 2", ""];
        const input = [...header, "using { /Verse.org/Simulation }", "", "using { Economy.Shop }", "", "hello := 1"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe("# Header comment line 1\n# Header comment line 2\n\nusing { /Verse.org/Simulation }\n\nusing { Economy.Shop }\nusing { Features }\n\nhello := 1");
    });

    it("preserve + grouping none + sort on (default config): adds a new bare import below the import already there", async () => {
        mockConfig({
            "behavior.preserveImportLocations": true,
            "behavior.importGrouping": "none",
            "behavior.sortImportsAlphabetically": true,
        });
        const input = ["using { Economy.Shop }", "", "hello := 1"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe("using { Economy.Shop }\nusing { Features }\n\nhello := 1");
    });

    it("preserve + grouping none + sort OFF: adds below the import already there", async () => {
        mockConfig({
            "behavior.preserveImportLocations": true,
            "behavior.importGrouping": "none",
            "behavior.sortImportsAlphabetically": false,
        });
        const input = ["using { Economy.Shop }", "", "hello := 1"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe("using { Economy.Shop }\nusing { Features }\n\nhello := 1");
    });

    it("preserve + grouping none + sort on: a new dotted consumer joins the block holding its bare provider, not the first block", async () => {
        mockConfig({
            "behavior.preserveImportLocations": true,
            "behavior.importGrouping": "none",
            "behavior.sortImportsAlphabetically": true,
        });
        const input = ["using { /Verse.org/Simulation }", "", "using { Features }", "", "hello := 1"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Economy.Shop }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe("using { /Verse.org/Simulation }\n\nusing { Features }\nusing { Economy.Shop }\n\nhello := 1");
    });

    // The dotted import can bring the first segment of the new one into scope.
    it("preserve + grouping none + sort on: a new bare import joins the last block, not the earlier one holding a dotted import", async () => {
        mockConfig({
            "behavior.preserveImportLocations": true,
            "behavior.importGrouping": "none",
            "behavior.sortImportsAlphabetically": true,
        });
        const input = ["using { Economy.Shop }", "", "using { /Verse.org/Simulation }", "", "hello := 1"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe("using { Economy.Shop }\n\nusing { /Verse.org/Simulation }\nusing { Features }\n\nhello := 1");
    });

    it("preserve + grouping none + sort on: a new absolute import joins the last block, not the first", async () => {
        mockConfig({
            "behavior.preserveImportLocations": true,
            "behavior.importGrouping": "none",
            "behavior.sortImportsAlphabetically": true,
        });
        const input = ["using { /Verse.org/Simulation }", "", "using { /Fortnite.com/Devices }", "", "hello := 1"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Fortnite.com/Random }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe("using { /Verse.org/Simulation }\n\nusing { /Fortnite.com/Devices }\nusing { /Fortnite.com/Random }\n\nhello := 1");
    });

    it("preserve + grouping none + sort on: an absolute and a relative import are added together, below the last block", async () => {
        mockConfig({
            "behavior.preserveImportLocations": true,
            "behavior.importGrouping": "none",
            "behavior.sortImportsAlphabetically": true,
        });
        const input = ["using { /Verse.org/Simulation }", "", "using { Features }", "", "hello := 1"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Fortnite.com/Random }", "using { Economy.Shop }"]);

        expect(written).toBe(2);
        // The relative one can resolve through the absolute one.
        expect(appliedText(input)).toBe("using { /Verse.org/Simulation }\n\nusing { Features }\nusing { /Fortnite.com/Random }\nusing { Economy.Shop }\n\nhello := 1");
    });

    it("preserve + grouping none + sort OFF: appends after the last import block, not the first", async () => {
        mockConfig({
            "behavior.preserveImportLocations": true,
            "behavior.importGrouping": "none",
            "behavior.sortImportsAlphabetically": false,
        });
        const input = ["using { /Verse.org/Simulation }", "", "using { Features }", "", "hello := 1"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Economy.Shop }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe("using { /Verse.org/Simulation }\n\nusing { Features }\nusing { Economy.Shop }\n\nhello := 1");
    });

    it("preserve + grouping none + sort OFF: appends after a block that opens below a header comment", async () => {
        mockConfig({
            "behavior.preserveImportLocations": true,
            "behavior.importGrouping": "none",
            "behavior.sortImportsAlphabetically": false,
        });
        const input = ["# Copyright 2026 MyGame", "", "using { /Verse.org/Simulation }", "", "hello := 1"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Economy.Shop }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe("# Copyright 2026 MyGame\n\nusing { /Verse.org/Simulation }\nusing { Economy.Shop }\n\nhello := 1");
    });

    it("preserve + grouping none + sort OFF: appends onto a block that ends the document", async () => {
        mockConfig({
            "behavior.preserveImportLocations": true,
            "behavior.importGrouping": "none",
            "behavior.sortImportsAlphabetically": false,
        });
        const input = ["code()", "using { /A }"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /B }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe("code()\nusing { /A }\nusing { /B }");
    });

    it("writes CRLF endings into a CRLF document when adding to an existing block", async () => {
        mockConfig({
            "behavior.preserveImportLocations": true,
            "behavior.importGrouping": "none",
            "behavior.sortImportsAlphabetically": true,
        });
        const input = "using { Economy.Shop }\r\n\r\nhello := 1\r\n";

        const written = await editor.addImportsToDocument(fakeDocument(input, vscode.EndOfLine.CRLF), ["using { Features }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe("using { Economy.Shop }\r\nusing { Features }\r\n\r\nhello := 1\r\n");
    });

    it("writes CRLF endings into a CRLF document when inserting a new block at the top", async () => {
        mockConfig({
            "behavior.preserveImportLocations": true,
            "behavior.importGrouping": "digestFirst",
        });
        const input = "hello := 1\r\nworld := 2\r\n";

        const written = await editor.addImportsToDocument(fakeDocument(input, vscode.EndOfLine.CRLF), ["using { /Fortnite.com/Random }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe("using { /Fortnite.com/Random }\r\n\r\nhello := 1\r\nworld := 2\r\n");
    });

    it("writes CRLF endings into a CRLF document when consolidating at the top", async () => {
        mockConfig({ "behavior.preserveImportLocations": false });
        const input = "using { /Verse.org/Simulation }\r\n\r\nhello := 1\r\n";

        const written = await editor.addImportsToDocument(fakeDocument(input, vscode.EndOfLine.CRLF), ["using { /Fortnite.com/Devices }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe("using { /Fortnite.com/Devices }\r\nusing { /Verse.org/Simulation }\r\n\r\nhello := 1\r\n");
    });

    it("leaves the stray endings of a mixed-ending document alone", async () => {
        const input = "using { /M }\nusing { /Z }\n\ncode()\r\nmore()\nlast()\n";

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /A }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe("using { /M }\nusing { /Z }\nusing { /A }\n\ncode()\r\nmore()\nlast()\n");
    });

    it("preserve + digestFirst: inserts at the top when the file has no existing imports", async () => {
        mockConfig({
            "behavior.preserveImportLocations": true,
            "behavior.importGrouping": "digestFirst",
        });
        const input = ["hello := 1", "world := 2"].join("\n");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Fortnite.com/Random }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe("using { /Fortnite.com/Random }\n\nhello := 1\nworld := 2");
    });

    describe("adding to a headered file with no import block", () => {
        it("preserve + grouping none: writes the new import below the header", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": true,
            });
            const input = ["# Copyright 2026 MyGame", "", "hello := 1"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Fortnite.com/Devices }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("# Copyright 2026 MyGame\n\nusing { /Fortnite.com/Devices }\n\nhello := 1");
        });

        it("preserve + digestFirst: writes below the only import when it is pinned", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "digestFirst",
                "behavior.sortImportsAlphabetically": true,
            });
            const input = ["# Copyright 2026 MyGame", "", "using { Economy.Shop } <#> note", "    body", "hello := 1"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Fortnite.com/Devices }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("# Copyright 2026 MyGame\n\nusing { Economy.Shop } <#> note\n    body\nusing { /Fortnite.com/Devices }\nhello := 1");
        });

        it("consolidating: writes the consolidated block below the header", async () => {
            mockConfig({ "behavior.preserveImportLocations": false });
            const input = ["# Copyright 2026 MyGame", "", "using { /Verse.org/Simulation }", "", "hello := 1"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Fortnite.com/Devices }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("# Copyright 2026 MyGame\n\nusing { /Fortnite.com/Devices }\nusing { /Verse.org/Simulation }\n\nhello := 1");
        });

        it("writes above an opener that never closes, not past the last line", async () => {
            mockConfig({ "behavior.preserveImportLocations": true });
            const input = ["<# note", "still note"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /B }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { /B }\n\n<# note\nstill note");
        });

        it("writes between a closed header and the unclosed opener below it", async () => {
            mockConfig({ "behavior.preserveImportLocations": true });
            const input = ["# Copyright 2026 MyGame", "<# unclosed", "more"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /B }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("# Copyright 2026 MyGame\nusing { /B }\n\n<# unclosed\nmore");
        });
    });

    describe("placement against an import anchored by a comment marker", () => {
        it("writes a new consumer below an anchored provider, past the indented comment it opens", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": true,
            });
            const input = ["using { Features } <#> why this is here", "    it brings Economy into scope", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Economy.Shop }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { Features } <#> why this is here\n    it brings Economy into scope\nusing { Economy.Shop }\ncode()");
        });

        it("writes a new consumer below an anchored provider, past the block comment it leaves open", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": true,
            });
            const input = ["using { Features } <# why this is here", "it brings Economy into scope", "#>", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Economy.Shop }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { Features } <# why this is here\nit brings Economy into scope\n#>\nusing { Economy.Shop }\ncode()");
        });

        it("keeps a new consumer out of a block that sits above the anchored provider it needs", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": true,
            });
            const input = ["using { /Verse.org/Simulation }", "", "using { Features } <#> note", "    body", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Economy.Shop }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { /Verse.org/Simulation }\n\nusing { Features } <#> note\n    body\nusing { Economy.Shop }\ncode()");
        });

        it("adds a new consumer to a block that sits below the anchored provider", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": true,
            });
            const input = ["using { Features } <#> note", "    body", "", "using { /Verse.org/Simulation }", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Economy.Shop }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { Features } <#> note\n    body\n\nusing { /Verse.org/Simulation }\nusing { Economy.Shop }\ncode()");
        });

        it("writes a new provider above the anchored consumer that depends on it", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": true,
            });
            const input = ["using { Economy.Shop } <#> note", "    body", "", "using { /Verse.org/Simulation }", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"], reportedOn("using { Features }", 0));

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { Features }\nusing { Economy.Shop } <#> note\n    body\n\nusing { /Verse.org/Simulation }\ncode()");
        });

        it("writes directly above the anchored consumer rather than into the block higher up", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": true,
            });
            const input = ["using { /Verse.org/Simulation }", "", "using { Economy.Shop } <#> note", "    body", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"], reportedOn("using { Features }", 2));

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { /Verse.org/Simulation }\n\nusing { Features }\nusing { Economy.Shop } <#> note\n    body\ncode()");
        });

        it("sort OFF: appends below the anchored provider rather than after the last block", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": false,
            });
            const input = ["using { /Verse.org/Simulation }", "", "using { Features } <#> note", "    body", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Economy.Shop }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { /Verse.org/Simulation }\n\nusing { Features } <#> note\n    body\nusing { Economy.Shop }\ncode()");
        });

        it("writes a new provider above the anchored consumer even when an anchored absolute path sits below it", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": true,
            });
            const input = ["using { Economy.Shop } <#> note", "    body", "using { /A } <#> note", "    body", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"], reportedOn("using { Features }", 0));

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { Features }\nusing { Economy.Shop } <#> note\n    body\nusing { /A } <#> note\n    body\ncode()");
        });

        it("writes a new provider directly above the anchored consumer, not above the file header", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": true,
            });
            const input = ["# Copyright 2026 MyGame", "", "using { Economy.Shop } <#> note", "    body", "using { /Verse.org/Simulation }", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"], reportedOn("using { Features }", 2));

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("# Copyright 2026 MyGame\n\nusing { Features }\nusing { Economy.Shop } <#> note\n    body\nusing { /Verse.org/Simulation }\ncode()");
        });

        it("adds a new absolute import to a block below an anchored bare import", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": true,
            });
            const input = ["using { Features } <#> why", "    body", "using { /Verse.org/Simulation }", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Fortnite.com/Devices }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { Features } <#> why\n    body\nusing { /Verse.org/Simulation }\nusing { /Fortnite.com/Devices }\ncode()");
        });

        it("digestFirst with two existing groups: keeps a new consumer out of the group above the anchored provider", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "digestFirst",
            });
            const input = ["using { /Verse.org/Simulation }", "", "using { Other }", "", "using { Features } <#> note", "    body", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Economy.Shop }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { /Verse.org/Simulation }\n\nusing { Other }\n\nusing { Features } <#> note\n    body\nusing { Economy.Shop }\ncode()");
        });

        it("digestFirst: adds two new imports below the last anchored one, the absolute one first", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "digestFirst",
            });
            const input = ["using { Economy.Shop } <#> note", "    body", "using { Features } <#> why", "    body", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Fortnite.com/Devices }", "using { Zone.Area }"]);

            expect(written).toBe(2);
            expect(appliedText(input)).toBe("using { Economy.Shop } <#> note\n    body\nusing { Features } <#> why\n    body\nusing { /Fortnite.com/Devices }\nusing { Zone.Area }\ncode()");
        });

        it("digestFirst: writes a displaced path on its own line while rebuilding the group in place", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "digestFirst",
            });
            const input = ["using { Economy.Shop } <#> note", "    body", "using { /Verse.org/Simulation }", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"], reportedOn("using { Features }", 0));

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { Features }\nusing { Economy.Shop } <#> note\n    body\nusing { /Verse.org/Simulation }\ncode()");
        });

        it("digestFirst: writes a new import below the anchored provider, not at the top", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "digestFirst",
            });
            const input = ["using { Features } <#> note", "    body", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Economy.Shop }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { Features } <#> note\n    body\nusing { Economy.Shop }\ncode()");
        });
    });

    describe("grouped placement against a relative import written in a later block", () => {
        it("digestFirst: keeps a new relative import out of the local group above a later relative import", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "digestFirst",
            });
            const input = ["using { Alpha }", "", "using { /Verse.org/Simulation }", "using { Beta.Gamma }", "", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Delta }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { Alpha }\n\nusing { /Verse.org/Simulation }\nusing { Beta.Gamma }\nusing { Delta }\n\ncode()");
        });

        it("localFirst: keeps a new relative import out of the local group above a later relative import", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "localFirst",
            });
            const input = ["using { Alpha }", "", "using { /Verse.org/Simulation }", "using { Beta.Gamma }", "", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Delta }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { Alpha }\n\nusing { /Verse.org/Simulation }\nusing { Beta.Gamma }\nusing { Delta }\n\ncode()");
        });

        it("adds a new relative import below the last block even when that holds only absolute imports", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "localFirst",
            });
            const input = ["using { Alpha }", "", "using { /Verse.org/Simulation }", "", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Delta }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { Alpha }\n\nusing { /Verse.org/Simulation }\nusing { Delta }\n\ncode()");
        });

        it("adds a new absolute import below a relative one rather than into the digest group above it", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "digestFirst",
            });
            const input = ["using { /Verse.org/Simulation }", "", "using { Alpha }", "using { Beta.Gamma }", "", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Fortnite.com/Devices }"]);

            expect(written).toBe(1);
            // Above the relative import, the new one could make its first segment
            // ambiguous.
            expect(appliedText(input)).toBe("using { /Verse.org/Simulation }\n\nusing { Alpha }\nusing { Beta.Gamma }\nusing { /Fortnite.com/Devices }\n\ncode()");
        });
    });

    describe("placement against an import pinned by the statements sharing its span", () => {
        it("keeps a new consumer out of a block that sits above the pinned provider it needs", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": true,
            });
            const input = ["using { /Verse.org/Simulation }", "X := 1", "using { Features }; MyVal := 5", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Economy.Shop }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { /Verse.org/Simulation }\nX := 1\nusing { Features }; MyVal := 5\nusing { Economy.Shop }\ncode()");
        });

        it("adds a new consumer to a block that sits below the pinned provider", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": true,
            });
            const input = ["using { Features }; MyVal := 5", "using { /Verse.org/Simulation }", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Economy.Shop }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { Features }; MyVal := 5\nusing { /Verse.org/Simulation }\nusing { Economy.Shop }\ncode()");
        });

        it("writes a new provider above the pinned consumer that depends on it", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": true,
            });
            const input = ["using { Economy.Shop }; MyVal := 5", "using { /Verse.org/Simulation }", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"], reportedOn("using { Features }", 0));

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { Features }\nusing { Economy.Shop }; MyVal := 5\nusing { /Verse.org/Simulation }\ncode()");
        });

        // No diagnostic shows that the pinned import is the consumer, so it can be the
        // provider.
        it("writes a new import below a pinned dotted import when the diagnostic points elsewhere", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": true,
            });
            const input = ["using { Economy.Shop }; MyVal := 5", "using { /Verse.org/Simulation }", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"], reportedOn("using { Features }", 2));

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { Economy.Shop }; MyVal := 5\nusing { /Verse.org/Simulation }\nusing { Features }\ncode()");
        });

        // The clause ends at column 22, and column 24 is in `MyVal := 5`.
        it("leaves a new import below a pinned consumer when the diagnostic is about the statement beside it", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": true,
            });
            const input = ["using { Economy.Shop }; MyVal := 5", "using { /Verse.org/Simulation }", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"], reportedOn("using { Features }", 0, 24));

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { Economy.Shop }; MyVal := 5\nusing { /Verse.org/Simulation }\nusing { Features }\ncode()");
        });

        // Column 8 is the `E` of Economy.
        it("still writes the provider above a shared-line consumer the diagnostic reports inside", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": true,
            });
            const input = ["using { Economy.Shop }; MyVal := 5", "using { /Verse.org/Simulation }", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"], reportedOn("using { Features }", 0, 8));

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { Features }\nusing { Economy.Shop }; MyVal := 5\nusing { /Verse.org/Simulation }\ncode()");
        });

        // The clause starts at column 8.
        it("reads the columns of a clause written after a definition", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": true,
            });
            const input = ["X := 1; using { Economy.Shop }", "using { /Verse.org/Simulation }", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"], reportedOn("using { Features }", 0, 16));

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { Features }\nX := 1; using { Economy.Shop }\nusing { /Verse.org/Simulation }\ncode()");
        });

        it("is not drawn above an import by a diagnostic on the definition preceding a clause", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": true,
            });
            const input = ["X := 1; using { Economy.Shop }", "using { /Verse.org/Simulation }", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"], reportedOn("using { Features }", 0, 0));

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("X := 1; using { Economy.Shop }\nusing { /Verse.org/Simulation }\nusing { Features }\ncode()");
        });

        // Only what is inside the clause is about the import, not the statements before
        // and after it.
        it.each([
            { where: "in the statement after the closing brace", line: 2, character: 8, above: false },
            { where: "in the statement before the opener", line: 0, character: 0, above: false },
            { where: "on the opener", line: 0, character: 8, above: true },
            { where: "on the path", line: 1, character: 4, above: true },
            { where: "on the closing brace", line: 2, character: 0, above: true },
        ])("places a new import by a diagnostic $where of a multi-line braced clause (#558)", async ({ line, character, above }) => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": true,
            });
            const input = ["Y := 1; using {", "    Economy.Shop", "}; X := 1", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"], reportedOn("using { Features }", line, character));

            expect(written).toBe(1);
            const clause = "Y := 1; using {\n    Economy.Shop\n}; X := 1\n";
            expect(appliedText(input)).toBe(above ? `using { Features }\n${clause}code()` : `${clause}using { Features }\ncode()`);
        });

        // Inside the braces the import would be a statement of the class body.
        it.each([
            { name: "after a multi-line clause", head: ["using {", "    Economy.Shop", "}; thing := class(base) {"], line: 2, character: 18 },
            { name: "after a one-line clause", head: ["using { Economy.Shop }; thing := class(base) {"], line: 0, character: 39 },
            { name: "with its brace on the next line", head: ["using { Economy.Shop }; thing := class(base)", "{"], line: 0, character: 39 },
        ])("leaves a new import below a braced class body $name (#558)", async ({ head, line, character }) => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": true,
            });
            const definition = [...head, "    X:int = 1", "", "}"].join("\n");
            const input = `${definition}\ncode()`;

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"], reportedOn("using { Features }", line, character));

            expect(written).toBe(1);
            expect(appliedText(input)).toBe(`${definition}\nusing { Features }\ncode()`);
        });

        // The compiler reports an unresolved path on the path line.
        it("writes above the pair when the diagnostic is on its second line", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": true,
            });
            const input = ["using { Other }; using:", "    Economy.Shop", "using { /Verse.org/Simulation }", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"], reportedOn("using { Features }", 1));

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { Features }\nusing { Other }; using:\n    Economy.Shop\nusing { /Verse.org/Simulation }\ncode()");
        });

        // Column 0 is in `X := 1`, and the `using:` starts at column 8.
        it("leaves a new import below a pinned pair when the diagnostic is about the statement beside its opener", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": true,
            });
            const input = ["X := 1; using:", "    Economy.Shop", "using { /Verse.org/Simulation }", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"], reportedOn("using { Features }", 0, 0));

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("X := 1; using:\n    Economy.Shop\nusing { /Verse.org/Simulation }\nusing { Features }\ncode()");
        });

        // Column 8 is the `u` of `using:`.
        it("still writes the provider above a pinned pair the diagnostic reports on its opener", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": true,
            });
            const input = ["X := 1; using:", "    Economy.Shop", "using { /Verse.org/Simulation }", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"], reportedOn("using { Features }", 0, 8));

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { Features }\nX := 1; using:\n    Economy.Shop\nusing { /Verse.org/Simulation }\ncode()");
        });

        // The path ends at column 16, and column 17 is in the comment.
        it("is not drawn above an import by a diagnostic past the path of a pinned pair", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": true,
            });
            const input = ["X := 1; using:", "    Economy.Shop # note", "using { /Verse.org/Simulation }", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"], reportedOn("using { Features }", 1, 17));

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("X := 1; using:\n    Economy.Shop # note\nusing { /Verse.org/Simulation }\nusing { Features }\ncode()");
        });

        it("writes a new import below the pair a pinned definition-headed line opens", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": true,
            });
            const input = ["X := 1; using { /A }; using:", "    Foo'Loc'", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("X := 1; using { /A }; using:\n    Foo'Loc'\nusing { Features }\ncode()");
        });

        it("writes a new import below a pinned dotted import when no diagnostic is named", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": true,
            });
            const input = ["using { Economy.Shop }; MyVal := 5", "using { /Verse.org/Simulation }", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { Economy.Shop }; MyVal := 5\nusing { /Verse.org/Simulation }\nusing { Features }\ncode()");
        });

        it("sort OFF: appends below the pinned provider rather than after the last block", async () => {
            mockConfig({
                "behavior.preserveImportLocations": true,
                "behavior.importGrouping": "none",
                "behavior.sortImportsAlphabetically": false,
            });
            const input = ["using { /Verse.org/Simulation }", "X := 1", "using { Features }; MyVal := 5", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Economy.Shop }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { /Verse.org/Simulation }\nX := 1\nusing { Features }; MyVal := 5\nusing { Economy.Shop }\ncode()");
        });
    });

    // The block goes above every pinned line, and a pinned import can provide for the
    // ones below it.
    describe("consolidating past an import pinned to its line", () => {
        const consolidating = {
            "behavior.preserveImportLocations": false,
            "behavior.importGrouping": "none",
            "behavior.sortImportsAlphabetically": true,
        };

        it("leaves a consumer written below a pinned provider on its line", async () => {
            mockConfig(consolidating);
            const input = ["using { Features }; X := 1", "using { Economy.Shop }", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Fortnite.com/Devices }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { Features }; X := 1\nusing { Economy.Shop }\nusing { /Fortnite.com/Devices }\ncode()");
        });

        it("leaves a consumer written above the pinned line on its line", async () => {
            mockConfig(consolidating);
            const input = ["using { Economy.Shop }", "using { Features }; MyVal := 5", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Fortnite.com/Devices }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { Economy.Shop }\n\nusing { Features }; MyVal := 5\nusing { /Fortnite.com/Devices }\ncode()");
        });

        it("writes a new consumer below the last import, past the pinned provider", async () => {
            mockConfig(consolidating);
            const input = ["using { Features }; MyVal := 5", "using { /Verse.org/Simulation }", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Economy.Shop }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { Features }; MyVal := 5\nusing { /Verse.org/Simulation }\nusing { Economy.Shop }\ncode()");
        });

        it("keeps a new import below the pinned dotted line when no diagnostic names it", async () => {
            mockConfig(consolidating);
            const input = ["using { /A }", "code()", "using { Economy.Shop }; X := 1", "more()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { /A }\n\ncode()\nusing { Economy.Shop }; X := 1\nusing { Features }\nmore()");
        });

        it("writes a new provider directly above a diagnosed pinned consumer, not into the block at the top", async () => {
            mockConfig(consolidating);
            const input = ["using { /A }", "code()", "using { Economy.Shop }; X := 1"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"], reportedOn("using { Features }", 2));

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { /A }\n\ncode()\nusing { Features }\nusing { Economy.Shop }; X := 1");
        });

        it("writes a new import below a pinned consumer when no diagnostic names it", async () => {
            mockConfig(consolidating);
            const input = ["using { Economy.Shop }; X := 1", "code()", "using { Features }; Y := 2", "more()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Economy }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { Economy.Shop }; X := 1\ncode()\nusing { Features }; Y := 2\nusing { Economy }\nmore()");
        });

        it("keeps both copies of a path written on either side of the pinned line", async () => {
            mockConfig(consolidating);
            const input = ["using { Economy.Shop }", "using { Features }; X := 1", "using { Economy.Shop }", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Fortnite.com/Devices }"]);

            expect(written).toBe(1);
            // The copy above can provide for the pinned line, and the copy below can need
            // it.
            expect(appliedText(input)).toBe("using { Economy.Shop }\nusing { Features }; X := 1\nusing { Economy.Shop }\nusing { /Fortnite.com/Devices }\ncode()");
        });

        it("splits the delete around a grounded import rather than taking its line with the block", async () => {
            mockConfig(consolidating);
            const input = ["using { Features }; MyVal := 5", "using { /A }", "using { Economy.Shop }", "using { /B }", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Fortnite.com/Devices }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { Features }; MyVal := 5\nusing { /A }\nusing { Economy.Shop }\nusing { /Fortnite.com/Devices }\nusing { /B }\ncode()");
        });

        it("grounds against a provider pinned by the comment it anchors, past the comment body", async () => {
            mockConfig(consolidating);
            const input = ["using { Features } <#> why this is here", "    it brings Economy into scope", "using { Economy.Shop }", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Fortnite.com/Devices }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { Features } <#> why this is here\n    it brings Economy into scope\nusing { Economy.Shop }\nusing { /Fortnite.com/Devices }\ncode()");
        });

        it("consolidates a file with nothing pinned exactly as before", async () => {
            mockConfig(consolidating);
            const input = ["using { /B }", "using { /A }", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /C }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { /A }\nusing { /B }\nusing { /C }\n\ncode()");
        });

        it("carries an import's annotation with it into the block", async () => {
            mockConfig(consolidating);
            const input = ["using { /A }", "# why /B is here", "using { /B }", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /C }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { /A }\n# why /B is here\nusing { /B }\nusing { /C }\n\ncode()");
        });

        it("withholds a movable duplicate of a pinned path when every using is absolute", async () => {
            mockConfig(consolidating);
            const input = ["using { /B }; X := 1", "using { /B }", "code()"].join("\n");

            const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /C }"]);

            expect(written).toBe(1);
            expect(appliedText(input)).toBe("using { /C }\n\nusing { /B }; X := 1\ncode()");
        });
    });
});

describe("import order in a file with absolute and relative imports", () => {
    const consolidating = { preferDotSyntax: false, sortAlphabetically: true, importGrouping: "none" };
    const mixed = ["using { /Verse.org/Simulation }", "using { /Fortnite.com/Devices }", "using { Features }", "using { /Z }", "using { /A }", "using { Economy.Shop }", "", "code()"];
    let editor: ImportDocumentEditor;

    beforeEach(() => {
        editor = new ImportDocumentEditor(new ImportFormatter());
        (vscode.workspace.applyEdit as unknown as jest.Mock).mockClear();
    });

    it.each(["/B", "Gadgets.Tools"])("auto-import adds %s below the last import and moves nothing", async (path) => {
        const input = mixed.join("\n");

        expect(await editor.addImportsToDocument(fakeDocument(input), [`using { ${path} }`])).toBe(1);
        expect(appliedText(input)).toBe([...mixed.slice(0, 6), `using { ${path} }`, ...mixed.slice(6)].join("\n"));
    });

    it("auto-import writes directly above the import that the error is on", async () => {
        const input = mixed.join("\n");
        const statement = "using { Economy }";

        expect(await editor.addImportsToDocument(fakeDocument(input), [statement], new Map([[statement, [{ line: 5, character: 8 }]]]))).toBe(1);
        expect(appliedText(input)).toBe([...mixed.slice(0, 5), statement, ...mixed.slice(5)].join("\n"));
    });

    it("auto-import writes above the first of several imports that the error is on", async () => {
        const input = mixed.join("\n");
        const statement = "using { /B }";
        const positions = [
            { line: 5, character: 8 },
            { line: 2, character: 8 },
        ];

        expect(await editor.addImportsToDocument(fakeDocument(input), [statement], new Map([[statement, positions]]))).toBe(1);
        expect(appliedText(input)).toBe([...mixed.slice(0, 2), statement, ...mixed.slice(2)].join("\n"));
    });

    it("Optimize Imports sorts each run of absolute imports and leaves the relative ones between them", () => {
        const organized = editor.buildOrganizedContent(mixed.join("\n"), [], consolidating);

        expect(organized).toBe(
            ["using { /Fortnite.com/Devices }", "using { /Verse.org/Simulation }", "using { Features }", "using { /A }", "using { /Z }", "using { Economy.Shop }", "", "code()"].join("\n"),
        );
        expect(editor.buildOrganizedContent(organized as string, [], consolidating)).toBe(organized);
    });

    it("Optimize Imports writes a new import directly above the import that the error is on", () => {
        const input = ["using { Features }", "using { Economy.Shop }", "", "code()"].join("\n");

        expect(editor.buildOrganizedContent(input, ["Economy"], consolidating, new Map([["Economy", [{ line: 1, character: 8 }]]]))).toBe(
            ["using { Features }", "using { Economy }", "using { Economy.Shop }", "", "code()"].join("\n"),
        );
    });
});

/**
 * A `using` resolves through the ones above it, so a provider goes above its consumer
 * even when a pinned import would hold it lower.
 */
describe("one conflict rule across both entry points", () => {
    let editor: ImportDocumentEditor;

    const input = ["using { Economy.Shop } <#> note", "    the marker body", "using { Features2 }; X := 1", "code()"].join("\n");
    const resolved = "using { Features }\nusing { Economy.Shop } <#> note\n    the marker body\nusing { Features2 }; X := 1\ncode()";

    beforeEach(() => {
        editor = new ImportDocumentEditor(new ImportFormatter());
        (vscode.workspace.applyEdit as unknown as jest.Mock).mockClear();
    });

    it("organize writes the provider above the diagnosed consumer although a pinned import follows", async () => {
        const outcome = await editor.organizeImports(fakeDocument(input), ["Features"], new Map([["Features", [{ line: 0, character: 8 }]]]));

        expect(outcome).toBe("applied");
        expect(appliedText(input)).toBe(resolved);
    });

    it("a consolidating add produces the same document", async () => {
        (vscode.workspace.getConfiguration as jest.Mock).mockReturnValueOnce({
            get: jest.fn().mockImplementation((key: string, defaultValue?: unknown) => (key === "behavior.preserveImportLocations" ? false : defaultValue)),
            update: jest.fn().mockResolvedValue(undefined),
        });

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"], new Map([["using { Features }", [{ line: 0, character: 8 }]]]));

        expect(written).toBe(1);
        expect(appliedText(input)).toBe(resolved);
    });

    it("a preserving add picks the same line", async () => {
        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { Features }"], new Map([["using { Features }", [{ line: 0, character: 8 }]]]));

        expect(written).toBe(1);
        expect(appliedText(input)).toBe("using { Features }\nusing { Economy.Shop } <#> note\n    the marker body\nusing { Features2 }; X := 1\ncode()");
    });
});

/** The guard catches a bug in a rebuild, so each test puts one in. */
describe("ImportDocumentEditor rewrite verification", () => {
    let editor: ImportDocumentEditor;
    const applyEditMock = () => vscode.workspace.applyEdit as unknown as jest.Mock;

    beforeEach(() => {
        editor = new ImportDocumentEditor(new ImportFormatter());
        applyEditMock().mockClear();
    });

    it("refuses to organize when the rebuild loses a line of code", async () => {
        const input = "using { /B }\nusing { /A }\ncode()\nmore()";
        jest.spyOn(editor, "buildOrganizedContent").mockReturnValue("using { /A }\nusing { /B }\n\ncode()");

        const outcome = await editor.organizeImports(fakeDocument(input), []);

        expect(outcome).toBe("refused");
        expect(applyEditMock()).not.toHaveBeenCalled();
    });

    it("refuses to organize when the rebuild drops an import", async () => {
        const input = "using { /B }\nusing { /A }\ncode()";
        jest.spyOn(editor, "buildOrganizedContent").mockReturnValue("using { /A }\n\ncode()");

        const outcome = await editor.organizeImports(fakeDocument(input), []);

        expect(outcome).toBe("refused");
        expect(applyEditMock()).not.toHaveBeenCalled();
    });

    it("organizes as usual when the rebuild is sound", async () => {
        const input = "using { /B }\nusing { /A }\ncode()";

        const outcome = await editor.organizeImports(fakeDocument(input), []);

        expect(outcome).toBe("applied");
        expect(appliedText(input)).toBe("using { /A }\nusing { /B }\n\ncode()");
    });

    it("refuses to add imports when the rebuilt text loses a line of code", async () => {
        const input = "using { /A }\ncode()\nmore()";
        jest.spyOn(editor, "buildPreservedContent").mockReturnValue("using { /A }\nusing { /B }\ncode()");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /B }"]);

        expect(written).toBe("refused");
        expect(applyEditMock()).not.toHaveBeenCalled();
    });

    it("refuses to add imports when the rebuilt text drops an import", async () => {
        const input = "using { /A }\ncode()";
        jest.spyOn(editor, "buildPreservedContent").mockReturnValue("using { /B }\ncode()");

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /B }"]);

        expect(written).toBe("refused");
        expect(applyEditMock()).not.toHaveBeenCalled();
    });

    // Null means that the splices collided.
    it("refuses to add imports when the rebuilt text could not be composed", async () => {
        jest.spyOn(editor, "buildPreservedContent").mockReturnValue(null);

        const written = await editor.addImportsToDocument(fakeDocument("code()"), ["using { /B }"]);

        expect(written).toBe("refused");
        expect(applyEditMock()).not.toHaveBeenCalled();
    });

    it("reports an edit that VS Code did not apply as rejected, not refused (#485)", async () => {
        const input = "using { /B }\nusing { /A }\ncode()";

        applyEditMock().mockResolvedValueOnce(false);
        expect(await editor.organizeImports(fakeDocument(input), [])).toBe("rejected");

        applyEditMock().mockResolvedValueOnce(false);
        expect(await editor.addImportsToDocument(fakeDocument(input), ["using { /C }"])).toBe("rejected");
    });

    it("adds imports as usual when the rebuilt text is sound", async () => {
        const input = "using { /A }\ncode()";

        const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /B }"]);

        expect(written).toBe(1);
        expect(appliedText(input)).toBe("using { /A }\nusing { /B }\ncode()");
    });

    /**
     * A guard that refuses a correct rewrite stops all imports, so this runs each
     * document shape with each setting that picks another branch.
     */
    describe("does not refuse a correct rewrite", () => {
        const documents: Array<[string, string]> = [
            ["an empty file", ""],
            ["no trailing newline", "using { /A }\ncode()"],
            ["a trailing newline", "using { /A }\ncode()\n"],
            ["CRLF", "using { /A }\r\ncode()\r\n"],
            ["only imports", "using { /A }\nusing { /B }"],
            ["no imports at all", "code()\nmore()"],
            ["a header comment", "# licence\n\nusing { /A }\n\ncode()"],
            ["an annotated import", "# why /A is here\nusing { /A }\n\ncode()"],
            ["an import pinned by a second statement", "X := 1; using { /A }\ncode()"],
            ["a commented-out import", "<#\nusing { /Old }\n#>\nusing { /A }\n\ncode()"],
            ["a multi-line braced clause", "using{\n    /A\n}\ncode()"],
            ["an indented using pair", "using:\n    /A\ncode()"],
            ["a using inside a module body", "using { /A }\n\nM := module:\n    using { /B }\n    F():void = {}"],
            ["two gapped blocks", "using { /A }\n\nusing { Local.One }\n\ncode()"],
            ["a relative import under an absolute one", "using { /A }\nusing { Local.One }\n\ncode()"],
        ];

        const settings: Array<[string, Record<string, unknown>]> = [
            ["defaults", {}],
            ["consolidating", { "behavior.preserveImportLocations": false }],
            ["consolidating, unsorted", { "behavior.preserveImportLocations": false, "behavior.sortImportsAlphabetically": false }],
            ["grouped local first", { "behavior.importGrouping": "localFirst" }],
            ["grouped digest first, consolidating", { "behavior.importGrouping": "digestFirst", "behavior.preserveImportLocations": false }],
            ["dot syntax, consolidating", { "behavior.importSyntax": "dot", "behavior.preserveImportLocations": false }],
        ];

        function useSettings(overrides: Record<string, unknown>): void {
            (vscode.workspace.getConfiguration as jest.Mock).mockReturnValueOnce({
                get: jest.fn().mockImplementation((key: string, defaultValue?: unknown) => (key in overrides ? overrides[key] : defaultValue)),
                update: jest.fn().mockResolvedValue(undefined),
            });
        }

        for (const [documentName, input] of documents) {
            for (const [settingsName, overrides] of settings) {
                it(`adds an import to ${documentName} with ${settingsName}`, async () => {
                    useSettings(overrides);

                    const written = await editor.addImportsToDocument(fakeDocument(input), ["using { /Fortnite.com/Devices }"]);

                    expect(written).toBe(1);
                    expect(applyEditMock()).toHaveBeenCalled();
                });

                it(`organizes ${documentName} with ${settingsName}`, async () => {
                    useSettings(overrides);

                    await expect(editor.organizeImports(fakeDocument(input), ["/Fortnite.com/Devices"])).resolves.toBe("applied");
                });
            }
        }
    });
});

describe("ImportDocumentEditor.buildPreservedContent", () => {
    let editor: ImportDocumentEditor;

    const defaults = { preferDotSyntax: false, sortAlphabetically: true, importGrouping: "none" };

    beforeEach(() => {
        editor = new ImportDocumentEditor(new ImportFormatter());
    });

    it("returns null for a path the document already imports", () => {
        expect(editor.buildPreservedContent("using { /A }\ncode()", ["/A"], defaults)).toBeNull();
    });

    it("returns null for blank paths", () => {
        expect(editor.buildPreservedContent("code()", ["  ", ""], defaults)).toBeNull();
    });

    it("leaves every line it does not rewrite untouched", () => {
        const input = "# note\nusing { /A }\n\ncode()\nmore()";
        expect(editor.buildPreservedContent(input, ["/B"], defaults)).toBe("# note\nusing { /A }\nusing { /B }\n\ncode()\nmore()");
    });

    it("keeps the stray endings of a mixed-ending file outside the rewrite", () => {
        const input = "using { /M }\nusing { /Z }\n\ncode()\r\nmore()\nlast()\n";
        expect(editor.buildPreservedContent(input, ["/A"], defaults)).toBe("using { /M }\nusing { /Z }\nusing { /A }\n\ncode()\r\nmore()\nlast()\n");
    });
});

describe("ImportDocumentEditor.organizeImports carries the diagnostic evidence", () => {
    let editor: ImportDocumentEditor;

    beforeEach(() => {
        editor = new ImportDocumentEditor(new ImportFormatter());
        (vscode.workspace.applyEdit as unknown as jest.Mock).mockClear();
    });

    it("writes the provider above the pinned consumer the diagnostic reports on", async () => {
        const input = ["using { Economy.Shop } <#> note", "    body", "code()"].join("\n");

        const outcome = await editor.organizeImports(fakeDocument(input), ["Features"], new Map([["Features", [{ line: 0, character: 0 }]]]));

        expect(outcome).toBe("applied");
        expect(appliedText(input)).toBe("using { Features }\nusing { Economy.Shop } <#> note\n    body\ncode()");
    });

    it("leaves the written order alone when the evidence names a line elsewhere", async () => {
        const input = ["using { Economy.Shop } <#> note", "    body", "code()"].join("\n");

        const outcome = await editor.organizeImports(fakeDocument(input), ["Features"], new Map([["Features", [{ line: 2, character: 0 }]]]));

        expect(outcome).toBe("applied");
        expect(appliedText(input)).toBe("using { Economy.Shop } <#> note\n    body\nusing { Features }\ncode()");
    });

    it("leaves the written order alone when the caller has no evidence at all", async () => {
        const input = ["using { Economy.Shop } <#> note", "    body", "code()"].join("\n");

        const outcome = await editor.organizeImports(fakeDocument(input), ["Features"]);

        expect(outcome).toBe("applied");
        expect(appliedText(input)).toBe("using { Economy.Shop } <#> note\n    body\nusing { Features }\ncode()");
    });
});

describe("ImportDocumentEditor spacing edits, applied", () => {
    let editor: ImportDocumentEditor;
    const applyEditMock = () => vscode.workspace.applyEdit as unknown as jest.Mock;

    beforeEach(() => {
        editor = new ImportDocumentEditor(new ImportFormatter());
        applyEditMock().mockClear();
    });

    /** Applies the spacing edits, if there are any, as VS Code does on a save. */
    async function applySpacing(document: vscode.TextDocument): Promise<void> {
        const edits = editor.computeEmptyLinesAfterImportsEdits(document);
        if (edits.length > 0) {
            const edit = new vscode.WorkspaceEdit();
            edit.set(document.uri, edits);
            await vscode.workspace.applyEdit(edit);
        }
    }

    it("does not enforce spacing after a module-scoped using", async () => {
        const input = ["using { /Top }", "", "M := module:", "    using { /Verse.org/Random }", "    F():void = {}", ""].join("\n");

        await applySpacing(fakeDocument(input));

        expect(applyEditMock()).not.toHaveBeenCalled();
    });

    it("does not enforce spacing after an import inside a block comment", async () => {
        const input = ["<#", "using { /Fortnite.com/Devices }", "#>", "", "code()"].join("\n");

        await applySpacing(fakeDocument(input));

        expect(applyEditMock()).not.toHaveBeenCalled();
    });

    it("still enforces spacing after the file-level import block", async () => {
        const input = ["using { /Top }", "code()"].join("\n");

        await applySpacing(fakeDocument(input));

        expect(appliedText(input)).toBe("using { /Top }\n\ncode()");
    });

    it("inserts a CRLF blank line in a CRLF document", async () => {
        const input = "using { /Top }\r\ncode()\r\n";

        await applySpacing(fakeDocument(input, vscode.EndOfLine.CRLF));

        expect(appliedText(input)).toBe("using { /Top }\r\n\r\ncode()\r\n");
    });
});

describe("ImportDocumentEditor.computeEmptyLinesAfterImportsEdits", () => {
    let editor: ImportDocumentEditor;

    function emptyLinesSetting(): { type: string; minimum: number; description: string } {
        const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "..", "package.json"), "utf8"));
        return manifest.contributes.configuration.properties["verseAutoImports.behavior.emptyLinesAfterImports"];
    }

    function mockEmptyLines(value: number): void {
        (vscode.workspace.getConfiguration as jest.Mock).mockReturnValueOnce({
            get: jest.fn().mockImplementation((key: string, defaultValue?: unknown) => (key === "behavior.emptyLinesAfterImports" ? value : defaultValue)),
            update: jest.fn().mockResolvedValue(undefined),
        });
    }

    beforeEach(() => {
        editor = new ImportDocumentEditor(new ImportFormatter());
        (vscode.workspace.applyEdit as unknown as jest.Mock).mockClear();
    });

    it("asks for an inserted blank line when the import block has none", () => {
        const edits = editor.computeEmptyLinesAfterImportsEdits(fakeDocument(["using { /Top }", "code()"].join("\n")));

        expect(edits).toHaveLength(1);
        expect(edits[0].range.start.line).toBe(1);
        expect(edits[0].range.isEmpty).toBe(true);
        expect(edits[0].newText).toBe("\n");
    });

    it("asks for a deletion when the import block has too many blank lines", () => {
        const edits = editor.computeEmptyLinesAfterImportsEdits(fakeDocument(["using { /Top }", "", "", "code()"].join("\n")));

        expect(edits).toHaveLength(1);
        expect(edits[0].newText).toBe("");
        expect(edits[0].range.start.line).toBe(1);
        expect(edits[0].range.end.line).toBe(2);
    });

    it("asks for nothing when the spacing already matches", () => {
        expect(editor.computeEmptyLinesAfterImportsEdits(fakeDocument(["using { /Top }", "", "code()"].join("\n")))).toEqual([]);
    });

    it("asks for nothing after a module-scoped using", () => {
        const input = ["using { /Top }", "", "M := module:", "    using { /Verse.org/Random }", "    F():void = {}", ""].join("\n");

        expect(editor.computeEmptyLinesAfterImportsEdits(fakeDocument(input))).toEqual([]);
    });

    it("asks for nothing after an import inside a block comment", () => {
        const input = ["<#", "using { /Fortnite.com/Devices }", "#>", "", "code()"].join("\n");

        expect(editor.computeEmptyLinesAfterImportsEdits(fakeDocument(input))).toEqual([]);
    });

    it("writes a CRLF blank line into a CRLF document", () => {
        const edits = editor.computeEmptyLinesAfterImportsEdits(fakeDocument("using { /Top }\r\ncode()\r\n", vscode.EndOfLine.CRLF));

        expect(edits[0].newText).toBe("\r\n");
    });

    it("deletes nothing when the setting is negative", () => {
        mockEmptyLines(-1);

        expect(editor.computeEmptyLinesAfterImportsEdits(fakeDocument(["using { /Top }", "code()"].join("\n")))).toEqual([]);
    });

    it("keeps the blank lines the file already has when the setting is negative", () => {
        mockEmptyLines(-1);

        const input = ["using { /Top }", "", "", "", "code()"].join("\n");

        expect(editor.computeEmptyLinesAfterImportsEdits(fakeDocument(input))).toEqual([]);
    });

    it("honours -1 only because package.json admits it, so the settings UI can offer it", () => {
        const setting = emptyLinesSetting();

        // The settings UI refuses a value below the declared minimum.
        expect(setting.minimum).toBeLessThanOrEqual(-1);
        expect(setting.description).toContain("-1");
    });

    it("declares the setting an integer, so the settings UI cannot offer a fraction", () => {
        expect(emptyLinesSetting().type).toBe("integer");
    });

    it("asks for nothing when a fractional setting rounds to the spacing the file already has", () => {
        mockEmptyLines(1.5);

        const input = ["using { /Top }", "", "", "code()"].join("\n");

        expect(editor.computeEmptyLinesAfterImportsEdits(fakeDocument(input))).toEqual([]);
    });

    it("converges on a fractional setting instead of editing on every pass", () => {
        mockEmptyLines(1.5);
        const edits = editor.computeEmptyLinesAfterImportsEdits(fakeDocument(["using { /Top }", "", "code()"].join("\n")));

        expect(edits).toHaveLength(1);
        expect(edits[0].newText).toBe("\n");

        mockEmptyLines(1.5);
        const settled = ["using { /Top }", "", "", "code()"].join("\n");

        expect(editor.computeEmptyLinesAfterImportsEdits(fakeDocument(settled))).toEqual([]);
    });

    it("keeps the spacing a fraction just below the opt-out asks it to keep", () => {
        mockEmptyLines(-0.4);

        const input = ["using { /Top }", "", "", "", "code()"].join("\n");

        expect(editor.computeEmptyLinesAfterImportsEdits(fakeDocument(input))).toEqual([]);
    });

    it("never edits the document itself", () => {
        editor.computeEmptyLinesAfterImportsEdits(fakeDocument(["using { /Top }", "code()"].join("\n")));

        expect(vscode.workspace.applyEdit).not.toHaveBeenCalled();
    });
});

describe("ImportDocumentEditor.moveImportUp", () => {
    const applyEditMock = () => vscode.workspace.applyEdit as unknown as jest.Mock;
    const statement = "using { /Verse.org }";
    const position = { line: 0, character: 8 };
    let editor: ImportDocumentEditor;

    beforeEach(() => {
        editor = new ImportDocumentEditor(new ImportFormatter());
        applyEditMock().mockReset();
        applyEditMock().mockResolvedValue(true);
    });

    it("moves the import above the one that needs it", async () => {
        const input = "using { Random }\nusing { /Verse.org }\n\ncode()\n";

        expect(editor.canMoveImportUp(fakeDocument(input), statement, position)).toBe(true);
        expect(await editor.moveImportUp(fakeDocument(input), statement, position)).toBe("applied");
        expect(appliedText(input)).toBe("using { /Verse.org }\nusing { Random }\n\ncode()\n");
    });

    it("changes nothing when the document no longer has a move to make", async () => {
        const input = "using { /Verse.org }\nusing { Random }\n\ncode()\n";

        expect(editor.canMoveImportUp(fakeDocument(input), statement, position)).toBe(false);
        expect(await editor.moveImportUp(fakeDocument(input), statement, position)).toBe("rejected");
        expect(applyEditMock()).not.toHaveBeenCalled();
    });

    it("computes the move from the text that a write ahead of it left", async () => {
        let text = "using { Random }\nusing { /Verse.org }\n\ncode()\n";
        const document = { ...fakeDocument(text), getText: () => text } as unknown as vscode.TextDocument;
        const inserted = "using { Random }\nusing { /Fortnite.com/Devices }\nusing { /Verse.org }\n\ncode()\n";
        applyEditMock().mockImplementationOnce(async () => {
            text = inserted;
            return true;
        });

        const first = editor.addImportsToDocument(document, ["using { /Fortnite.com/Devices }"]);
        const second = editor.moveImportUp(document, statement, position);

        expect(await first).toBe(1);
        expect(await second).toBe("applied");
        const last = applyEditMock().mock.calls.length - 1;
        expect(appliedText(inserted, last)).toBe("using { /Verse.org }\nusing { Random }\nusing { /Fortnite.com/Devices }\n\ncode()\n");
    });
});

describe("ImportDocumentEditor.replaceWithQualifiedName (#551)", () => {
    const applyEditMock = () => vscode.workspace.applyEdit as unknown as jest.Mock;
    const input = "using { /Verse.org/SpatialMath }\n\nA:vector3 = Make()\nB:vector3 = Make()\n";
    const replacement = { identifier: "vector3", qualifiedName: "(/Verse.org/SpatialMath:)vector3", position: { line: 3, character: 2 }, lineText: "B:vector3 = Make()" };
    let editor: ImportDocumentEditor;

    beforeEach(() => {
        editor = new ImportDocumentEditor(new ImportFormatter());
        applyEditMock().mockReset();
        applyEditMock().mockResolvedValue(true);
    });

    it.each(["\n", "\r\n"])("replaces only the identifier at the position with line ending %j", async (eol) => {
        const text = input.replace(/\n/g, eol);

        expect(await editor.replaceWithQualifiedName(fakeDocument(text), replacement)).toBe(true);
        expect(appliedText(text)).toBe(text.replace("B:vector3", "B:(/Verse.org/SpatialMath:)vector3"));
    });

    it("replaces nothing when a write ahead of it moves the same identifier of another line to the position", async () => {
        let text = input;
        const document = { ...fakeDocument(text), getText: () => text } as unknown as vscode.TextDocument;
        applyEditMock().mockImplementationOnce(async () => {
            text = appliedText(input);
            return true;
        });

        const autoImport = editor.addImportsToDocument(document, ["using { /Fortnite.com/Devices }"]);
        const replaced = editor.replaceWithQualifiedName(document, replacement);

        expect(await autoImport).toBe(1);
        expect(text.split("\n")[3]).toBe("A:vector3 = Make()");
        expect(await replaced).toBe(false);
        expect(applyEditMock()).toHaveBeenCalledTimes(1);
    });

    it.each([
        ["other text is at the position", input.replace("B:vector3", "B:vector2")],
        ["the identifier is part of a longer one", input.replace("B:vector3", "B:vector3i")],
        ["the document is now shorter", "using { /Verse.org/SpatialMath }"],
    ])("replaces nothing when %s", async (_case, text) => {
        expect(await editor.replaceWithQualifiedName(fakeDocument(text), replacement)).toBe(false);
        expect(applyEditMock()).not.toHaveBeenCalled();
    });

    it("reports a rejected edit", async () => {
        applyEditMock().mockResolvedValue(false);

        expect(await editor.replaceWithQualifiedName(fakeDocument(input), replacement)).toBe(false);
    });
});

describe("ImportDocumentEditor.addImportToModule", () => {
    const applyEditMock = () => vscode.workspace.applyEdit as unknown as jest.Mock;
    const add = (text: string, moduleChain = ["Outer"]) => new ImportDocumentEditor(new ImportFormatter()).addImportToModule(fakeDocument(text), { importStatement: "using { Inner }", moduleChain });

    beforeEach(() => {
        applyEditMock().mockReset();
        applyEditMock().mockResolvedValue(true);
    });

    it.each([
        ["a colon body", "Outer := module:\n    Inner := module:\n", "Outer := module:\n    using { Inner }\n    Inner := module:\n"],
        ["a braced body", "Outer := module\n{\n    Inner := module{}\n}\n", "Outer := module\n{\n    using { Inner }\n    Inner := module{}\n}\n"],
        [
            "the same import in a module inside it",
            "Outer := module:\n    B := module:\n        using { Inner }\n",
            "Outer := module:\n    using { Inner }\n    B := module:\n        using { Inner }\n",
        ],
        ["CRLF line ends", "Outer := module:\r\n  # Parts\r\n  Inner := module:\r\n", "Outer := module:\r\n  using { Inner }\r\n  # Parts\r\n  Inner := module:\r\n"],
        [
            "the same import in another module",
            "Outer := module:\n    A:int = 1\nLast := module:\n    using { Inner }\n",
            "Outer := module:\n    using { Inner }\n    A:int = 1\nLast := module:\n    using { Inner }\n",
        ],
    ])("writes the first line of the body, for %s", async (_case, text, expected) => {
        expect(await add(text)).toBe(1);
        expect(appliedText(text)).toBe(expected);
    });

    it("finds the module by its whole chain", async () => {
        const text = "B := module:\n    X:int = 1\nA := module:\n    B := module:\n        X:int = 1\n";

        expect(await add(text, ["A", "B"])).toBe(1);
        expect(appliedText(text)).toBe(text.replace("        X", "        using { Inner }\n        X"));
    });

    it.each([
        ["the dot style", "    using. Inner\n"],
        ["the indented style", "    using:\n        Inner\n"],
        ["braces on more than one line", "    using\n    {\n        Inner\n    }\n"],
    ])("writes nothing when the body already has the import, in %s", async (_case, existing) => {
        expect(await add(`Outer := module:\n${existing}    Inner := module:\n`)).toBe(0);
        expect(applyEditMock()).not.toHaveBeenCalled();
    });

    it.each([
        ["the module is gone", "Other := module:\n    A:int = 1\n"],
        ["the body is empty", "Outer := module:\nA:int = 1\n"],
        ["the body starts on the line of the head", "Outer := module{ A:int = 1\n    B:int = 2\n}\n"],
        ["a comment runs from the head into the body", "Outer := module: <# Parts\n    and more #>\n    A:int = 1\n"],
    ])("writes nothing when %s", async (_case, text) => {
        expect(await add(text)).toBe("rejected");
        expect(applyEditMock()).not.toHaveBeenCalled();
    });

    it("reports a rejected edit", async () => {
        applyEditMock().mockResolvedValueOnce(false);

        expect(await add("Outer := module:\n    Inner := module:\n")).toBe("rejected");
    });
});

/**
 * A quick fix can arrive while an auto-import is in flight, and must not read the
 * document before that write is applied.
 */
describe("ImportDocumentEditor write serialization", () => {
    let editor: ImportDocumentEditor;
    const applyEditMock = () => vscode.workspace.applyEdit as unknown as jest.Mock;

    /** Every read (getText) and every apply, in order. */
    let trace: string[];

    /** The applyEdit calls that wait for their release, in order. */
    let pendingApplies: Array<() => void>;

    const input = ["using { /Verse.org/Simulation }", "", "hello := 1"].join("\n");

    const tracedDocument = (uri: string): vscode.TextDocument =>
        ({
            ...fakeDocument(input),
            uri: { toString: () => uri },
            getText: () => {
                trace.push("read");
                return input;
            },
        }) as unknown as vscode.TextDocument;

    /** Runs the queued microtasks and releases no applyEdit. */
    const settle = async (): Promise<void> => {
        for (let i = 0; i < 20; i++) {
            await Promise.resolve();
        }
    };

    const releaseApplies = async (): Promise<void> => {
        while (pendingApplies.length > 0) {
            pendingApplies.shift()!();
            await settle();
        }
    };

    beforeEach(() => {
        editor = new ImportDocumentEditor(new ImportFormatter());
        trace = [];
        pendingApplies = [];
        applyEditMock().mockReset();
        applyEditMock().mockImplementation(() => {
            trace.push("apply");
            return new Promise<boolean>((resolve) => pendingApplies.push(() => resolve(true)));
        });
    });

    // The other tests of this file share the mock.
    afterEach(() => {
        applyEditMock().mockReset();
        applyEditMock().mockResolvedValue(true);
    });

    it("does not let a second write read the document while the first is applying", async () => {
        const document = tracedDocument("file:///test.verse");

        const first = editor.addImportsToDocument(document, ["using { /Fortnite.com/Devices }"]);
        const second = editor.organizeImports(document, ["/UnrealEngine.com/Temporary/SpatialMath"]);

        await settle();

        expect(trace).toEqual(["read", "apply"]);

        await releaseApplies();
        expect(await first).toBe(1);
        expect(await second).toBe("applied");

        expect(trace.lastIndexOf("read")).toBeGreaterThan(trace.indexOf("apply"));
    });

    it("runs a write queued behind one whose apply rejected", async () => {
        const document = tracedDocument("file:///test.verse");

        applyEditMock().mockImplementationOnce(() => {
            trace.push("apply");
            return Promise.reject(new Error("apply rejected"));
        });

        const first = editor.addImportsToDocument(document, ["using { /Fortnite.com/Devices }"]);
        const second = editor.organizeImports(document, ["/UnrealEngine.com/Temporary/SpatialMath"]);

        await settle();
        await releaseApplies();

        expect(await first).toBe("rejected");
        expect(await second).toBe("applied");
        expect(trace.filter((entry) => entry === "apply").length).toBeGreaterThan(1);
    });

    it("does not queue a write on one document behind a write on another", async () => {
        const one = tracedDocument("file:///one.verse");
        const other = tracedDocument("file:///other.verse");

        const first = editor.addImportsToDocument(one, ["using { /Fortnite.com/Devices }"]);
        const second = editor.addImportsToDocument(other, ["using { /Fortnite.com/Devices }"]);

        await settle();

        expect(trace).toEqual(["read", "apply", "read", "apply"]);

        await releaseApplies();
        expect(await first).toBe(1);
        expect(await second).toBe(1);
    });
});
