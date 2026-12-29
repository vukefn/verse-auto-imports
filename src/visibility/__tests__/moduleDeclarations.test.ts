import * as fs from "fs";
import * as path from "path";
import { findExplicitModuleDeclarations, moduleStatements } from "../moduleDeclarations";

describe("findExplicitModuleDeclarations", () => {
    it("finds the colon form", () => {
        const declarations = findExplicitModuleDeclarations("Tools := module:\n    X:int = 1\n");

        expect(declarations).toHaveLength(1);
        expect(declarations[0]).toMatchObject({ name: "Tools", chain: ["Tools"], line: 1 });
        expect(declarations[0].visibility).toBeUndefined();
    });

    it("finds the brace form, opened on the same line or the next", () => {
        const declarations = findExplicitModuleDeclarations("A := module {}\nB := module\n{\n}\n");

        expect(declarations.map((declaration) => declaration.name)).toEqual(["A", "B"]);
    });

    it("finds the dotted form and nests what follows it on the line", () => {
        const declarations = findExplicitModuleDeclarations("Inventory := module. Item := module {}\n");

        expect(declarations.map((declaration) => declaration.chain)).toEqual([["Inventory"], ["Inventory", "Item"]]);
    });

    it("ignores a `>` after the keyword, which the compiler rejects", () => {
        expect(findExplicitModuleDeclarations("Tools := module>\n    X:int = 1\n")).toEqual([]);
    });

    it("captures a visibility specifier and its span", () => {
        const content = "Tools<public> := module {}\n";
        const [declaration] = findExplicitModuleDeclarations(content);

        expect(declaration.visibility).toEqual({ start: 5, end: 13, keyword: "public" });
        expect(content.slice(declaration.visibility!.start, declaration.visibility!.end)).toBe("<public>");
    });

    it("picks the visibility out of a stacked specifier block", () => {
        const content = "Tools<internal><final> := module {}\n";
        const [declaration] = findExplicitModuleDeclarations(content);

        expect(declaration.visibility?.keyword).toBe("internal");
        expect(content.slice(declaration.visibility!.start, declaration.visibility!.end)).toBe("<internal>");
    });

    it("spans the whole of a scoped specifier, module list included", () => {
        const content = "Tools<scoped{ModuleA, ModuleB}> := module {}\n";
        const [declaration] = findExplicitModuleDeclarations(content);

        expect(declaration.visibility?.keyword).toBe("scoped");
        expect(content.slice(declaration.visibility!.start, declaration.visibility!.end)).toBe("<scoped{ModuleA, ModuleB}>");
    });

    it("captures epic_internal, which read as a bare declaration would get a second specifier stacked beside it", () => {
        const content = "Tools<epic_internal> := module {}\n";
        const [declaration] = findExplicitModuleDeclarations(content);

        expect(declaration.visibility?.keyword).toBe("epic_internal");
        expect(content.slice(declaration.visibility!.start, declaration.visibility!.end)).toBe("<epic_internal>");
    });

    it("reads a named access level, which no keyword list can reach", () => {
        const content = "Tools<SharedScope> := module {}\n";
        const [declaration] = findExplicitModuleDeclarations(content);

        expect(declaration.visibility?.keyword).toBe("SharedScope");
        expect(content.slice(declaration.visibility!.start, declaration.visibility!.end)).toBe("<SharedScope>");
    });

    it("prefers a keyword entry to a bare identifier stacked beside it", () => {
        const content = "Tools<final><public> := module {}\n";
        const [declaration] = findExplicitModuleDeclarations(content);

        expect(declaration.visibility?.keyword).toBe("public");
        expect(content.slice(declaration.visibility!.start, declaration.visibility!.end)).toBe("<public>");
    });

    it("leaves an entry carrying arguments alone, since a named access level is written bare", () => {
        const [declaration] = findExplicitModuleDeclarations("Tools<available{MinUploadedAtFNVersion := 3000}> := module {}\n");

        expect(declaration.visibility).toBeUndefined();
    });

    it("points the insertion point at the end of the name when there is no specifier", () => {
        const content = "Tools := module {}\n";
        const [declaration] = findExplicitModuleDeclarations(content);

        expect(content.slice(0, declaration.insertionPoint)).toBe("Tools");
    });

    it("keeps a quoted suffix, which is part of the identifier and of the path", () => {
        const [declaration] = findExplicitModuleDeclarations("Tools'v2' := module {}\n");

        expect(declaration.name).toBe("Tools'v2'");
    });

    it("nests by indentation", () => {
        const declarations = findExplicitModuleDeclarations("Outer := module:\n    Inner := module:\n        Deep := module {}\nSibling := module {}\n");

        expect(declarations.map((declaration) => declaration.chain)).toEqual([["Outer"], ["Outer", "Inner"], ["Outer", "Inner", "Deep"], ["Sibling"]]);
    });

    it("closes a module when indentation returns to its level", () => {
        const declarations = findExplicitModuleDeclarations("Outer := module:\n    Inner := module {}\n    Other := module {}\n");

        expect(declarations.map((declaration) => declaration.chain)).toEqual([["Outer"], ["Outer", "Inner"], ["Outer", "Other"]]);
    });

    it("nests a braced module's members where they sit at or left of its own indent", () => {
        const content = "Systems<scoped{ModuleA}> := module{\nB<public> := module:\n    X<public> := module {}\n}\nLater := module {}\n";

        const declarations = findExplicitModuleDeclarations(content);

        expect(declarations.map((declaration) => declaration.chain)).toEqual([["Systems"], ["Systems", "B"], ["Systems", "B", "X"], ["Later"]]);
    });

    it("nests the same way when the brace opens the body on the next line", () => {
        const content = "Systems := module\n{\nB := module:\n    X := module {}\n}\nLater := module {}\n";

        const declarations = findExplicitModuleDeclarations(content);

        expect(declarations.map((declaration) => declaration.chain)).toEqual([["Systems"], ["Systems", "B"], ["Systems", "B", "X"], ["Later"]]);
    });

    it("returns a sibling to the enclosing module when the braced body it follows was written left of its declaration", () => {
        const content = "Outer := module:\n    Inner := module{\nMember := module:\n    Q:int = 1\n    }\n    Kept := module {}\n";

        const declarations = findExplicitModuleDeclarations(content);

        // `Member` reads as open on indentation alone at `Kept`, so closing only
        // from the top would leave it shielding `Inner`, whose `}` has passed.
        expect(declarations.map((declaration) => declaration.chain)).toEqual([["Outer"], ["Outer", "Inner"], ["Outer", "Inner", "Member"], ["Outer", "Kept"]]);
    });

    it("returns the sibling the same way when the brace opened the body on the next line", () => {
        const content = "Outer := module:\n    Inner := module\n    {\nMember := module:\n    Q:int = 1\n    }\n    Kept := module {}\n";

        const declarations = findExplicitModuleDeclarations(content);

        expect(declarations.map((declaration) => declaration.chain)).toEqual([["Outer"], ["Outer", "Inner"], ["Outer", "Inner", "Member"], ["Outer", "Kept"]]);
    });

    it("closes one braced body of several without closing those still open around it", () => {
        const content = "Systems := module{\nB := module:\n    C := module{\nD := module:\n        Z:int = 1\n    }\n    E := module {}\n}\nSibling := module {}\n";

        const declarations = findExplicitModuleDeclarations(content);

        expect(declarations.map((declaration) => declaration.chain)).toEqual([["Systems"], ["Systems", "B"], ["Systems", "B", "C"], ["Systems", "B", "C", "D"], ["Systems", "B", "E"], ["Sibling"]]);
    });

    it("keeps the chain of braces opened on one line", () => {
        const declarations = findExplicitModuleDeclarations("M := module{ N := module{\n}}\n");

        expect(declarations.map((declaration) => declaration.chain)).toEqual([["M"], ["M", "N"]]);
    });

    it("holds a braced module open through a colon module written at its indent", () => {
        const content = "Outer := module:\n    Inner := module{\n    Leaf := module:\n        Y:int = 1\n    }\nSibling := module:\n";

        const declarations = findExplicitModuleDeclarations(content);

        expect(declarations.map((declaration) => declaration.chain)).toEqual([["Outer"], ["Outer", "Inner"], ["Outer", "Inner", "Leaf"], ["Sibling"]]);
    });

    it("leaves a single-quoted brace out of the depth that closes a module", () => {
        // A quoted suffix cannot hold a brace, so one between quotes delimits
        // nothing; counting it would strand the depth for the rest of the file.
        const held = "Systems := module{\nOpen:char = '{'\nB := module:\n    X:int = 1\n}\nLater := module {}\n";
        expect(findExplicitModuleDeclarations(held).map((declaration) => declaration.chain)).toEqual([["Systems"], ["Systems", "B"], ["Later"]]);

        const closed = "Systems := module{\nShut:char = '}'\nB := module:\n    X:int = 1\n}\nLater := module {}\n";
        expect(findExplicitModuleDeclarations(closed).map((declaration) => declaration.chain)).toEqual([["Systems"], ["Systems", "B"], ["Later"]]);
    });

    it("skips a declaration inside a line comment", () => {
        expect(findExplicitModuleDeclarations("# Ghost := module {}\nReal := module {}\n").map((declaration) => declaration.name)).toEqual(["Real"]);
    });

    it("reports one-based lines", () => {
        const declarations = findExplicitModuleDeclarations("\n\nTools := module {}\n");

        expect(declarations[0].line).toBe(3);
    });

    it("does not match a name that only starts with module", () => {
        expect(findExplicitModuleDeclarations("Inventory := modulex\n")).toEqual([]);
    });
});

describe("moduleStatements", () => {
    it.each<[string, string, Record<string, string[]>]>([
        ["a colon body", "A := module:\n    X:int = 1\n\n    c := class:\n        Y:int = 1\nZ:int = 1\n", { "": ["Z:int = 1"], A: ["X:int = 1", "c := class:\n        Y:int = 1"] }],
        [
            "a braced body without indentation",
            "A := module\n{\nX:int = 1\nB := module { Y:int = 1; Z:int = 2 }\n}\nW:int = 1\n",
            { "": ["W:int = 1"], A: ["X:int = 1"], "A/B": ["Y:int = 1", "Z:int = 2"] },
        ],
        ["the dotted form, which a semicolon ends", "A := module. X:int = 1; Y:int = 2\n", { "": ["Y:int = 2"], A: ["X:int = 1"] }],
        ["a dotted chain with a body below", "A := module. B := module:\n    X:int = 1\nY:int = 1\n", { "": ["Y:int = 1"], A: [], "A/B": ["X:int = 1"] }],
        ["a class body below a statement beside the declaration", "A := module { c := class:\n    X:int = 1\n}\n", { "": [], A: ["c := class:\n    X:int = 1"] }],
        ["both parts of a module", "A := module { X:int = 1 }\nA := module { Y:int = 1 }\n", { "": [], A: ["X:int = 1", "Y:int = 1"] }],
        ["semicolons inside brackets", "s := struct { X:int = 0; Y:int = 0 }; Z:int = 1\n", { "": ["s := struct { X:int = 0; Y:int = 0 }", "Z:int = 1"] }],
        ["brackets that end left of the body", "A := module:\n    X:[]int = array{\n1}\n    Y:int = 1\n", { "": [], A: ["X:[]int = array{\n1}", "Y:int = 1"] }],
        ["a value on the next line", "X :=\n    import(\n        /P/Y)\nZ:int = 1\n", { "": ["X :=\n    import(\n        /P/Y)", "Z:int = 1"] }],
        ["a module on the line below its name", "A :=\n    module:\n        X:int = 1\nY:int = 1\n", { "": ["Y:int = 1"], A: ["X:int = 1"] }],
        ["a comment that takes a line out of the body", "A := module:\n    X:int = 1\n<# n #>    Y:int = 1\n", { "": ["Y:int = 1"], A: ["X:int = 1"] }],
        ["a bracket in a quoted name", "X'(':int = 1\nY:int = 1\n", { "": ["X'(':int = 1", "Y:int = 1"] }],
    ])("reads %s", (_name, content, expected) => {
        expect(Object.fromEntries(moduleStatements(content))).toEqual(expected);
        expect(Object.fromEntries(moduleStatements(content.replace(/\n/g, "\r\n")))).toEqual(JSON.parse(JSON.stringify(expected).replace(/\\n/g, "\\r\\n")));
    });

    it.each(["A := module {\n    X:int = 1\n", "A := module { X:int = 1 }}\n", "F(X:int\n"])("gives no answer when the brackets do not match: %j", (content) => {
        expect(() => moduleStatements(content)).toThrow("bracket");
    });

    it("finds every module of Epic's digests", () => {
        const digests = path.join(__dirname, "..", "..", "..", "test-fixtures", "digests");
        for (const digest of fs.readdirSync(digests).filter((file) => file.endsWith(".verse"))) {
            const content = fs.readFileSync(path.join(digests, digest), "utf8");
            const declared = new Set(findExplicitModuleDeclarations(content).map(({ chain }) => chain.join("/")));

            expect([...moduleStatements(content).keys()].filter((module) => module !== "").sort()).toEqual([...declared].sort());
        }
    });
});
