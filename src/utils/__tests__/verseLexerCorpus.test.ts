import { allUsingPaths, scanModuleImports } from "../../imports/ImportScanner";
import { classifyLines, LINE_SPLIT } from "../../imports/lineClassification";
import { scanModuleAliases } from "../../imports/moduleAliases";
import { findExplicitModuleDeclarations } from "../../visibility/moduleDeclarations";
import { countBraces, maskCommentsAndStrings } from "../verseText";

/**
 * One probe corpus for every entry point built on the lexer. Each assertion is made
 * twice: that the readers agree with each other, and that their answer is right.
 *
 * `L<n>` marks text that is a statement the file makes. `D<n>` marks comment or
 * literal text, which must reach neither `maskCommentsAndStrings` nor
 * `codeOutsideLiterals`.
 */

/** The sentinels a reader left standing, in source order. */
function surviving(text: string): string[] {
    return [...text.matchAll(/\b[LD]\d+\b/g)].map((match) => match[0]);
}

/** What each reader makes of the source, reduced to the sentinels it left as statement text. */
function readers(source: string): { masker: string[]; scanner: string[] } {
    return {
        masker: surviving(maskCommentsAndStrings(source)),
        scanner: surviving(
            classifyLines(source.split(LINE_SPLIT))
                .map((line) => line.codeOutsideLiterals)
                .join("\n"),
        ),
    };
}

interface Probe {
    /** What the construct is, phrased as the rule it tests. */
    name: string;
    source: string;
    /** The sentinels that are statement text, in source order. Everything else must be gone. */
    live: string[];
}

const probes: Probe[] = [
    {
        // The masker had no `'` state at all, so the `#` ended the line.
        name: "a `#` inside a char literal is content",
        source: "Hash := '#'; L1 := 1\n",
        live: ["L1"],
    },
    {
        // The masker read this `"` as opening a string that swallowed the rest.
        name: 'a `"` inside a char literal opens no string',
        source: "Quote := '\"'; L1 := 1\n",
        live: ["L1"],
    },
    {
        // `'\{'` is a char literal holding a brace, not a brace.
        name: "an escaped brace in a char literal delimits nothing",
        source: "Brace := '\\{'; L1 := 1\n",
        live: ["L1"],
    },
    {
        // An interpolation body is ordinary code, so the inner `"` opens a new
        // string, and the `#` in it is content.
        name: "a `#` inside a string nested in an interpolation is content",
        source: 'Label := "a{F("#")}b"; L1 := 1\n',
        live: ["L1"],
    },
    {
        // A bare `#` is legal inside a quoted segment suffix, where it is part
        // of the path rather than a comment opener.
        name: "a `#` inside a quoted segment suffix is part of the identifier",
        source: "using { Economy.Shop'a#b' }\nL1 := 1\n",
        live: ["L1"],
    },
    {
        name: "a `#` inside a string is content, and the rest of the line is code",
        source: 'Tag := "a#b"; L1 := 1\n',
        live: ["L1"],
    },
    {
        // `"a<#c#>#b"` is the string `"a#b"`: a block comment beats a string
        // literal, and the literal survives across it.
        name: "a block comment written inside a string is removed, and the string survives it",
        source: 'Tag := "a<# D1 #>b"; L1 := 1\n',
        live: ["L1"],
    },
    {
        name: "an escaped quote does not close the string it is written in",
        source: 'Quote := "he said \\" D1 "; L1 := 1\n',
        live: ["L1"],
    },
    {
        // A `<#>` in a literal is text. The line below must be indented past it: at
        // column 0 it would end a body that was opened by mistake.
        name: "a `<#>` inside a string opens no body over the indented lines below it",
        source: 'Label := "a<#>b"\n    L1 := 1\n        L2 := 2\n',
        live: ["L1", "L2"],
    },
    {
        // The same marker one scope out, where it is a marker. Kept beside the
        // case above so the pair says which half of the rule each pins.
        name: "a `<#>` written outside a literal on the same shape does open one",
        source: 'Label := "ab" <#>\n    D1 := 1\n        D2 := 2\nL1 := 3\n',
        live: ["L1"],
    },
    {
        // Only the masker leaked here: blankCommentRange read the `<#` of a
        // `<#>` as a block opener, so everything below the body stayed comment.
        name: "a `<#>` inside a marker body opens no block comment",
        source: "<#>\n    D1 <#> D2\nL1 := 1\n",
        live: ["L1"],
    },
    {
        // Inside a block comment a `<#>` is text, so the `#>` that follows closes
        // the block.
        name: "a `<#>` inside a block comment opens no nested block",
        source: "<# D1 <#> D2 #>\nL1 := 1\n",
        live: ["L1"],
    },
    {
        // The other direction of the same rule, and the one already pinned: a
        // `<#` in a marker body is a real opener and outlives the body.
        name: "a `<#` inside a marker body outlives the body",
        source: "<#>\n    D1 <# D2\nD3 := 1 #>\nL1 := 1\n",
        live: ["L1"],
    },
    {
        // A `<#` in a line comment opens a block that outlives the line.
        name: "a `<#` inside a line comment outlives the line",
        source: "# D1 <# D2\nD3 := 1 #>\nL1 := 1\n",
        live: ["L1"],
    },
    {
        // The line comment ends at its own newline where the block it opened
        // closed on the line, and the text between the two is trivia either way.
        name: "a line comment that closes its block still ends with its line",
        source: "# D1 <# D2 #> D3\nL1 := 1\n",
        live: ["L1"],
    },
    {
        // The line comment goes on to the end of the line that the `#>` sits on.
        name: "a line comment resumes after the block opened in it closes",
        source: "# D1 <# D2\nD3 := 1\n#> D4\nL1 := 1\n",
        live: ["L1"],
    },
    {
        // The `<#` in the marker's tail opens a block, and the body takes its
        // indentation from the line that closes it. So `D4` is body text and `L1`
        // is not.
        name: "a `<#` inside a `<#>` marker's own tail outlives the marker's line",
        source: "<#> D1 <# D2\nD3 := 1\n#>\n    D4\nL1 := 1\n",
        live: ["L1"],
    },
    {
        // The dedented `D3` inside the block does not end the body, so `D5` is
        // still body text and only `L1` is a statement.
        name: "a marker body resumes after the block opened in it closes",
        source: "<#>\n    D1 <# D2\nD3 := 1\n    #> D4\n    D5\nL1 := 1\n",
        live: ["L1"],
    },
    {
        // A `<#>` in a line comment opens neither a block nor a body. The indented
        // line below shows a body opened by mistake, and the last one a block.
        name: "a `<#>` inside a line comment opens nothing over the lines below it",
        source: "# D1 <#> D2\n    L1 := 1\nL2 := 2\n",
        live: ["L1", "L2"],
    },
    {
        // Two indent models ended the body on different lines: a tab counted as
        // one column in the scanner and four in the masker.
        name: "a marker body indented with a tab ends where a two-space line meets it",
        source: "\t<#>\n\t\tD1 := 1\n  L1 := 1\n",
        live: ["L1"],
    },
    {
        name: "a marker body runs through a blank line",
        source: "<#>\n    D1 := 1\n\n    D2 := 1\nL1 := 1\n",
        live: ["L1"],
    },
    {
        name: "a declaration inside a string is not a declaration",
        source: 'Snippet := "D1 := module {}"\nL1 := 1\n',
        live: ["L1"],
    },
    {
        // An unterminated literal is the one place the two readers are allowed
        // to differ, so the sentinel after it is not asserted here; the line
        // below it must reach both regardless.
        name: "an unterminated string does not carry past its line",
        source: 'Broken := "oops\nL1 := 1\n',
        live: ["L1"],
    },
    {
        // The interpolation closed on its line, so only the string is open at the
        // end, and a string does not carry.
        name: "an unterminated string that held a closed interpolation does not carry either",
        source: 'Broken := "a{B}c\nL1 := 1\n',
        live: ["L1"],
    },
];

describe("verse lexer probe corpus", () => {
    describe.each(probes)("$name", ({ source, live }) => {
        it("both readers agree on which text is a statement", () => {
            const { masker, scanner } = readers(source);

            expect(masker).toEqual(scanner);
        });

        it("and what they agree on is the language's answer", () => {
            const { masker, scanner } = readers(source);

            expect(masker).toEqual(live);
            expect(scanner).toEqual(live);
        });
    });
});

describe("verse lexer probe corpus, brace depth", () => {
    // Each source below balances. The scanner does not carry an interpolation
    // across lines, so the three spanning cases are the masker's alone.
    it.each([
        ["a brace in a char literal", "Body := module:\n    Brace := '{'\n"],
        ["an escaped brace in a char literal", "Body := module:\n    Brace := '\\{'\n"],
        ["a brace in a string", 'Body := module:\n    Text := "{"\n'],
        ["a brace in a comment", "Body := module:\n    Note := 1 # {\n"],
        ["a balanced braced body", "Body := module {\n    Field := 1\n}\n"],
        ["an interpolation holding a map", 'Body := module:\n    Text := "a{map{1=>2}}b"\n'],
        ["an interpolation spanning lines", 'Body := module:\n    Msg := "Score: {\n        Points}"\n'],
        // Without its brace count the carried frame would end at the first `}`
        // below.
        ["a block brace inside an interpolation spanning lines", 'Body := module:\n    Msg := "a{map{1=>2\n    }}b"\n'],
        // A versetest of the compiler: the block comment ends on the line below the
        // interpolation it was opened inside.
        ["a block comment inside an interpolation spanning lines", 'Body := module:\n    Msg := "ab{<# note\n    #>}cd"\n'],
    ])("returns to zero across %s", (_name, source) => {
        const masked = maskCommentsAndStrings(source);

        expect(countBraces(masked, 0, masked.length, 0)).toBe(0);
    });
});

describe("verse lexer probe corpus, comments splicing a token", () => {
    it("rejoins a token a comment was written into, which only codeWithoutComments may do", () => {
        // codeOutsideLiterals joins the token that a comment splits. The masker
        // keeps the offsets and cannot.
        const [line] = classifyLines(["us<# note #>ing { /A }"]);

        expect(line.codeWithoutComments).toBe("using { /A }");
        expect(line.codeOutsideLiterals).toBe("using { /A }");
        expect(line.kind).toBe("code");
    });
});

/**
 * The same constructs through the readers built on the two entry points: a dropped
 * path lets an import be removed, and a declaration read from a comment is edited
 * as if it were real.
 */
describe("verse lexer probe corpus, the readers built on it", () => {
    const paths = (source: string): string[] => allUsingPaths(source.split(LINE_SPLIT));

    it("keeps what a `<#>` inside a string does not comment out", () => {
        // Indented below the string, or a marker wrongly opened at column 0 is
        // closed again by the next line at column 0 and nothing is lost.
        const source = 'Label := "a<#>b"\n    Inner := module:\n        using { /Verse.org/Simulation }\n';

        expect(paths(source)).toEqual(["/Verse.org/Simulation"]);
        expect(findExplicitModuleDeclarations(source).map((declaration) => declaration.name)).toEqual(["Inner"]);
    });

    it("keeps the enclosing module across an interpolation that spans lines", () => {
        // The `{` is inside the literal, so its `}` on the line below must not
        // close `Outer`.
        const source = 'Outer := module {\n    Msg := "Score: {\n        Points}"\n    Inner := module {\n        X := 1\n    }\n}\n';

        expect(findExplicitModuleDeclarations(source).map((declaration) => declaration.chain.join("."))).toEqual(["Outer", "Outer.Inner"]);
    });

    it("drops what a `<#>` marker body really does comment out", () => {
        const source = "<#>\n    using { /Verse.org/Simulation }\n    Hidden := module {}\nReal := module {}\n";

        expect(paths(source)).toEqual([]);
        expect(findExplicitModuleDeclarations(source).map((declaration) => declaration.name)).toEqual(["Real"]);
    });

    it("keeps a statement written after a char literal on the same line", () => {
        const source = "Hash := '#'; using { /Verse.org/Simulation }\nGfx := import(/A/B)\n";

        expect(paths(source)).toEqual(["/Verse.org/Simulation"]);
        expect([...scanModuleAliases(source.split(LINE_SPLIT)).keys()]).toEqual(["Gfx"]);
    });

    it("counts no path out of string text where a path counts as imported, and over-counts where it does not", () => {
        // scanModuleImports must not take a path from string text, because that
        // withholds an import the file needs. allUsingPaths must report too much
        // rather than too little, because its empty answer lets an import be
        // removed.
        //
        // In the first source the braces are an interpolation, so its body is code
        // and only the `using` is masked. The second has none and is masked whole.
        const interpolating = 'Snippet := "using { /Verse.org/Simulation }"\n';
        // The dotted style, so the second source carries no brace at all.
        const plain = 'Snippet := "using. /Verse.org/Simulation"\nOther := "Inner := module {}"\n';

        for (const source of [interpolating, plain]) {
            expect(scanModuleImports(source.split(LINE_SPLIT))).toEqual([]);
            expect(paths(source)).toEqual(["/Verse.org/Simulation"]);
            expect(findExplicitModuleDeclarations(source)).toEqual([]);
        }
    });
});
