import { ImportFormatter } from "../ImportFormatter";

describe("ImportFormatter.isModuleImport", () => {
    it("default mode: a bare identifier is not a module import", () => {
        expect(ImportFormatter.isModuleImport("using { Features }")).toBe(false);
    });

    it("atFileScope: a bare identifier is a module import", () => {
        expect(ImportFormatter.isModuleImport("using { Features }", undefined, { atFileScope: true })).toBe(true);
    });

    it("a slash-form relative path is never a module import, in either mode", () => {
        expect(ImportFormatter.isModuleImport("using { Sub/Deep }")).toBe(false);
        expect(ImportFormatter.isModuleImport("using { Sub/Deep }", undefined, { atFileScope: true })).toBe(false);
    });

    it("a parent-relative path keeps its pre-existing dot-rule classification (out of scope to change)", () => {
        // The `.` in `../UI/MainMenu` makes it a module import in both modes.
        expect(ImportFormatter.isModuleImport("using { ../UI/MainMenu }")).toBe(true);
        expect(ImportFormatter.isModuleImport("using { ../UI/MainMenu }", undefined, { atFileScope: true })).toBe(true);
    });

    it("an absolute path is a module import in both modes", () => {
        expect(ImportFormatter.isModuleImport("using { /Verse.org/Simulation }")).toBe(true);
        expect(ImportFormatter.isModuleImport("using { /Verse.org/Simulation }", undefined, { atFileScope: true })).toBe(true);
    });

    it("a dotted reference is a module import in both modes", () => {
        expect(ImportFormatter.isModuleImport("using { Economy.Shop }")).toBe(true);
        expect(ImportFormatter.isModuleImport("using { Economy.Shop }", undefined, { atFileScope: true })).toBe(true);
    });

    it("atFileScope: recognizes a bare identifier uniformly across all three syntactic styles", () => {
        expect(ImportFormatter.isModuleImport("using { Features }", undefined, { atFileScope: true })).toBe(true);
        expect(ImportFormatter.isModuleImport("using. Features", undefined, { atFileScope: true })).toBe(true);
        expect(ImportFormatter.isModuleImport("using:", "    Features", { atFileScope: true })).toBe(true);
    });

    // ImportScanner then keeps the statement where it is, because a rewrite would
    // delete the lines between `using:` and its path.
    it("a using: over a line carrying no path is not a module import", () => {
        expect(ImportFormatter.isModuleImport("using:", "", { atFileScope: true })).toBe(false);
        expect(ImportFormatter.isModuleImport("using:", "    ", { atFileScope: true })).toBe(false);
        expect(ImportFormatter.isModuleImport("using:", "    # the path below", { atFileScope: true })).toBe(false);
        expect(ImportFormatter.isModuleImport("using:", "# a note of its own", { atFileScope: true })).toBe(false);
    });

    // A bare identifier has no `/` or `.` to decide by, so a definition after it
    // must not be read as a part of it.
    it("atFileScope: a bare dotted import sharing its line with a definition is a module import", () => {
        expect(ImportFormatter.isModuleImport("using. Features; MyVal := 5", undefined, { atFileScope: true })).toBe(true);
        expect(ImportFormatter.isModuleImport("using. /Verse.org/Simulation; MyVal := 5", undefined, { atFileScope: true })).toBe(true);
        expect(ImportFormatter.isModuleImport("using. Economy.Shop; MyVal := 5", undefined, { atFileScope: true })).toBe(true);
    });

    // Outside file scope a bare identifier is an instance, and a dot in the code
    // after it changes nothing.
    it("default mode: a local-scope dotted using sharing its line stays a local-scope using", () => {
        expect(ImportFormatter.isModuleImport("using. Instance; MyVal := 5")).toBe(false);
        expect(ImportFormatter.isModuleImport("using. Instance; MyVal := Foo.Bar")).toBe(false);
    });

    // No space is needed after the `.`.
    it("atFileScope: a dotted import written without a space after the dot is a module import", () => {
        expect(ImportFormatter.isModuleImport("using.Features", undefined, { atFileScope: true })).toBe(true);
    });
});

describe("ImportFormatter.stripTrailingComment", () => {
    it("removes a line comment and its leading whitespace", () => {
        expect(ImportFormatter.stripTrailingComment("/Verse.org/Simulation # keep me")).toBe("/Verse.org/Simulation");
    });

    it("removes a block comment, including the opening angle bracket", () => {
        expect(ImportFormatter.stripTrailingComment("/Verse.org/Simulation <# keep me #>")).toBe("/Verse.org/Simulation");
    });

    it("leaves content without a comment untouched apart from trimming", () => {
        expect(ImportFormatter.stripTrailingComment("  /Verse.org/Simulation  ")).toBe("/Verse.org/Simulation");
    });

    it("returns an empty string when the content is only a comment", () => {
        expect(ImportFormatter.stripTrailingComment(" # just a note")).toBe("");
    });

    it("keeps a `#` inside a quoted segment suffix, which is identifier text", () => {
        expect(ImportFormatter.stripTrailingComment(" /mygame@fortnite.com/mygame/Mod'a#b' ")).toBe("/mygame@fortnite.com/mygame/Mod'a#b'");
    });

    it("splits at the comment after a suffix holding a `#`, not at the one inside it", () => {
        expect(ImportFormatter.stripTrailingComment("/mygame@fortnite.com/mygame/Mod'a#b' # note")).toBe("/mygame@fortnite.com/mygame/Mod'a#b'");
    });

    it("splits at the first opener, at an offset into the original text", () => {
        expect(ImportFormatter.stripTrailingComment("us<##>ing { /A } # note")).toBe("us");
    });
});

describe("ImportFormatter.extractTrailingComment", () => {
    it("returns a line comment without the whitespace ahead of it", () => {
        expect(ImportFormatter.extractTrailingComment("using { /Verse.org/Simulation } # network only")).toBe("# network only");
    });

    it("returns a block comment from its opening angle bracket", () => {
        expect(ImportFormatter.extractTrailingComment("using { /A } <# keep me #>")).toBe("<# keep me #>");
    });

    it("returns an indented comment marker with the text after it", () => {
        expect(ImportFormatter.extractTrailingComment("using { /A } <#> why this is here")).toBe("<#> why this is here");
    });

    it("returns an empty string when there is no comment", () => {
        expect(ImportFormatter.extractTrailingComment("using { /A }")).toBe("");
    });

    it("returns an empty string for a `#` inside a quoted segment suffix", () => {
        expect(ImportFormatter.extractTrailingComment("using { /mygame@fortnite.com/mygame/Mod'a#b' }")).toBe("");
    });

    it("recomposes the original with stripTrailingComment, which splits at the same point", () => {
        const content = "/Verse.org/Simulation # keep me";
        expect(`${ImportFormatter.stripTrailingComment(content)} ${ImportFormatter.extractTrailingComment(content)}`).toBe(content);
    });
});

describe("ImportFormatter trailing comments on import statements", () => {
    let formatter: ImportFormatter;

    beforeEach(() => {
        formatter = new ImportFormatter();
    });

    // A comment left on the path would swallow the closing brace of the new
    // statement.
    it("dot syntax: does not carry a trailing comment into the extracted path", () => {
        expect(formatter.extractPathFromImport("using. /Verse.org/Simulation # keep me")).toBe("/Verse.org/Simulation");
    });

    it("braced syntax: does not carry a trailing comment into the extracted path", () => {
        expect(formatter.extractPathFromImport("using { /Verse.org/Simulation } # keep me")).toBe("/Verse.org/Simulation");
    });

    it("dot syntax: a trailing block comment is stripped too", () => {
        expect(formatter.extractPathFromImport("using. /Verse.org/Simulation <# keep me #>")).toBe("/Verse.org/Simulation");
    });

    it("self-heals an already-corrupted statement with the comment inside the braces", () => {
        expect(formatter.extractPathFromImport("using { /Verse.org/Simulation # keep me }")).toBe("/Verse.org/Simulation");
    });

    it("returns null when the statement carries no path, only a comment", () => {
        expect(formatter.extractPathFromImport("using. # just a note")).toBeNull();
    });

    it("a rewritten dot-syntax import with a trailing comment emits a well-formed statement", () => {
        const path = formatter.extractPathFromImport("using. /Verse.org/Simulation # keep me");
        expect(formatter.groupAndFormatImports([path as string], false, true, "none")).toEqual(["using { /Verse.org/Simulation }"]);
    });

    // The braced statement is in the comment of a dotted one.
    it("dot syntax: a trailing comment holding `using { X }` does not hijack the path", () => {
        expect(formatter.extractPathFromImport("using. Economy.Shop # was using { Inventory }")).toBe("Economy.Shop");
    });

    it("dot syntax: a full path survives a trailing comment holding `using { X }`", () => {
        expect(formatter.extractPathFromImport("using. /mygame@fortnite.com/mygame/Economy/Shop # see using { Vendor }")).toBe("/mygame@fortnite.com/mygame/Economy/Shop");
    });

    // isDigestImport passes a bare path to this when it contains "using", as
    // "Housing" does. The path itself must then stay.
    it("a bare path whose segment ends in `using` is not read as a dotted statement", () => {
        expect(formatter.extractPathFromImport("/mygame@fortnite.com/mygame/Housing.Shop")).toBeNull();
    });

    it("reports the code written after a braced statement", () => {
        expect(formatter.textAfterImport("using { /mygame@fortnite.com/mygame/Economy/Shop }; MyVal := 5")).toBe("; MyVal := 5");
    });

    it("reports nothing after a braced statement that is the whole line", () => {
        expect(formatter.textAfterImport("using { /Verse.org/Simulation }")).toBe("");
    });

    // The dotted content ends before a statement that shares its line.
    it("reports the code written after a dotted statement, which has no closing delimiter", () => {
        expect(formatter.textAfterImport("using. /Verse.org/Simulation; MyVal := 5")).toBe("; MyVal := 5");
    });

    it("reports nothing after a dotted statement that is the whole line", () => {
        expect(formatter.textAfterImport("using. /Verse.org/Simulation")).toBe("");
    });

    // Every character a dotted content may hold, so the capture cannot end
    // early on an ordinary path: `.` and `-` in a label, `@` before the account,
    // `/` between segments, `_` and a digit in an identifier.
    it("carries a whole path through the dotted capture", () => {
        expect(formatter.extractPathFromImport("using. /mygame@fortnite.com/my-game_2/Economy.Shop")).toBe("/mygame@fortnite.com/my-game_2/Economy.Shop");
        expect(formatter.textAfterImport("using. /mygame@fortnite.com/my-game_2/Economy.Shop")).toBe("");
    });

    // Without the quoted suffix the path would name `Economy.Shop`, a different
    // module.
    it("carries a quoted segment suffix through the dotted capture", () => {
        expect(formatter.extractPathFromImport("using. Economy.Shop'Loc'")).toBe("Economy.Shop'Loc'");
        expect(formatter.textAfterImport("using. Economy.Shop'Loc'")).toBe("");
        expect(formatter.extractPathFromImport("using. /a/b'; x := 5'")).toBe("/a/b'; x := 5'");
    });

    it("carries a qualified path through the dotted capture", () => {
        expect(formatter.extractPathFromImport("using. (/A/M:)M")).toBe("(/A/M:)M");
        expect(formatter.textAfterImport("using. (/A/M:)M")).toBe("");
    });

    // The capture ends before an unbalanced `'`, and the leftover text keeps the
    // line from a rebuild.
    it("ends the capture before content it cannot lex, leaving the remainder over", () => {
        expect(formatter.extractPathFromImport("using. /a/b'c")).toBe("/a/b");
        expect(formatter.textAfterImport("using. /a/b'c")).toBe("'c");
    });

    it("reports nothing for a line that writes no statement", () => {
        expect(formatter.textAfterImport("MyVal := 5")).toBe("");
    });

    it("a trailing comment does not change module-import classification", () => {
        // Without stripping, the `.` in a comment such as `# see Foo.Bar` made a
        // bare local-scope using look like a dotted module import.
        expect(ImportFormatter.isModuleImport("using. Instance # see Foo.Bar")).toBe(false);
        expect(ImportFormatter.isModuleImport("using. /Verse.org/Simulation # note")).toBe(true);
        expect(ImportFormatter.isModuleImport("using:", "    Features # note", { atFileScope: true })).toBe(true);
    });
});

describe("ImportFormatter.groupAndFormatImports", () => {
    let formatter: ImportFormatter;

    beforeEach(() => {
        formatter = new ImportFormatter();
    });

    it("digestFirst with sorting: local group keeps its imports in written order", () => {
        const result = formatter.groupAndFormatImports(["/Verse.org/Simulation", "Economy.Shop", "Features"], false, true, "digestFirst");
        expect(result).toEqual(["using { /Verse.org/Simulation }", "", "using { Economy.Shop }", "using { Features }"]);
    });

    it("sorting: an absolute path never crosses a relative one", () => {
        const result = formatter.groupAndFormatImports(["Systems.Economy", "/Verse.org/Simulation", "Zeta", "/Fortnite.com/Devices", "Alpha", "Features.Economy"], false, true, "none");
        expect(result).toEqual(["using { Systems.Economy }", "using { /Verse.org/Simulation }", "using { Zeta }", "using { /Fortnite.com/Devices }", "using { Alpha }", "using { Features.Economy }"]);
    });

    it("sorting: each run of absolute paths is sorted on its own", () => {
        const result = formatter.groupAndFormatImports(["/D", "/C", "Features", "/B", "/A"], false, true, "none");
        expect(result).toEqual(["using { /C }", "using { /D }", "using { Features }", "using { /A }", "using { /B }"]);
    });

    // Estonian sorts Z before T, so it stands for a user whose locale differs.
    it("sorting: the order does not depend on the locale of the user (#558)", () => {
        const original = String.prototype.localeCompare;
        const spy = jest.spyOn(String.prototype, "localeCompare").mockImplementation(function (this: string, that: string, locales?: Intl.LocalesArgument) {
            return original.call(this, that, (locales ?? "et") as string);
        });
        try {
            expect("/Zones".localeCompare("/Tools")).toBeLessThan(0);
            expect(formatter.groupAndFormatImports(["/Zones", "/Tools"], false, true, "none")).toEqual(["using { /Tools }", "using { /Zones }"]);
        } finally {
            spy.mockRestore();
        }
    });

    it("grouping: each run of absolute paths is grouped on its own", () => {
        const local = "/mygame@fortnite.com/mygame";
        const result = formatter.groupAndFormatImports([`${local}/A`, "/Verse.org/Simulation", "Features", `${local}/B`, "/Fortnite.com/Devices"], false, true, "digestFirst");
        expect(result).toEqual(["using { /Verse.org/Simulation }", "", `using { ${local}/A }`, "using { Features }", "", "using { /Fortnite.com/Devices }", "", `using { ${local}/B }`]);
    });

    it("grouping none without sorting: leaves the original order untouched", () => {
        const result = formatter.groupAndFormatImports(["Zeta", "Economy.Shop", "/Verse.org/Simulation"], false, false, "none");
        expect(result).toEqual(["using { Zeta }", "using { Economy.Shop }", "using { /Verse.org/Simulation }"]);
    });

    it("digestFirst: a digest path keeps its place between two relative ones", () => {
        const result = formatter.groupAndFormatImports(["Zeta", "/Verse.org/Simulation", "Economy.Shop"], false, false, "digestFirst");
        expect(result).toEqual(["using { Zeta }", "", "using { /Verse.org/Simulation }", "", "using { Economy.Shop }"]);
    });

    it("localFirst with sorting: the local absolute group precedes the digest group", () => {
        const result = formatter.groupAndFormatImports(["/Verse.org/Simulation", "/mygame@fortnite.com/mygame/Utils", "/mygame@fortnite.com/mygame/Combat"], false, true, "localFirst");
        expect(result).toEqual(["using { /mygame@fortnite.com/mygame/Combat }", "using { /mygame@fortnite.com/mygame/Utils }", "", "using { /Verse.org/Simulation }"]);
    });

    it("localFirst: only the absolute paths above the first relative one change order", () => {
        const result = formatter.groupAndFormatImports(
            ["/Verse.org/Simulation", "/mygame@fortnite.com/mygame/Utils", "Economy.Shop", "/mygame@fortnite.com/mygame/Combat", "Features"],
            false,
            true,
            "localFirst",
        );
        expect(result).toEqual([
            "using { /mygame@fortnite.com/mygame/Utils }",
            "",
            "using { /Verse.org/Simulation }",
            "",
            "using { Economy.Shop }",
            "using { /mygame@fortnite.com/mygame/Combat }",
            "using { Features }",
        ]);
    });

    it("localFirst without sorting: the relative locals keep their written order below the digest group", () => {
        const result = formatter.groupAndFormatImports(["/Verse.org/Simulation", "Features", "Economy.Shop"], false, false, "localFirst");
        expect(result).toEqual(["using { /Verse.org/Simulation }", "", "using { Features }", "using { Economy.Shop }"]);
    });

    it("localFirst with no absolute local import opens no blank line above the digest group", () => {
        const result = formatter.groupAndFormatImports(["/Verse.org/Simulation", "Economy.Shop"], false, true, "localFirst");
        expect(result).toEqual(["using { /Verse.org/Simulation }", "", "using { Economy.Shop }"]);
    });

    it("localFirst with no digest import writes one group and no blank line", () => {
        const result = formatter.groupAndFormatImports(["/mygame@fortnite.com/mygame/Utils", "Economy.Shop"], false, true, "localFirst");
        expect(result).toEqual(["using { /mygame@fortnite.com/mygame/Utils }", "using { Economy.Shop }"]);
    });

    // An unknown value, as from a hand-edited settings.json, must not drop the
    // imports.
    it.each(["typo", "digestfirst", "", "None"])("an unrecognised grouping value %p falls back to ungrouped output instead of dropping imports", (grouping) => {
        const paths = ["/Verse.org/Simulation", "Features", "Features.Economy"];
        const result = formatter.groupAndFormatImports(paths, false, false, grouping);
        expect(result).toEqual(["using { /Verse.org/Simulation }", "using { Features }", "using { Features.Economy }"]);
    });

    it("an unrecognised grouping value still honours sorting", () => {
        const result = formatter.groupAndFormatImports(["/B", "/A", "Features"], false, true, "typo");
        expect(result).toEqual(["using { /A }", "using { /B }", "using { Features }"]);
    });
});
