import { moduleImportsAround } from "../moduleBody";

const TEXT = `using { /File }
Outer := module:
    using { /Outer }

    Inner<public> := module:
        using:
            /Inner
        thing := class:
            Run():void =
                using { Local }
                Print("")
    Sibling := module:
        using { /Sibling }
Braced := module {
    using { /Braced }
    A:int = 1
}
B:int = 2
`;

const lineOf = (text: string) => TEXT.split("\n").findIndex((line) => line.includes(text));

describe("moduleImportsAround", () => {
    it.each([
        ["in nested modules", "Print", ["/File", "/Inner", "/Outer"]],
        ["that is a member of the outer module", "Inner<public>", ["/File", "/Outer"]],
        ["in a braced module", "A:int", ["/File", "/Braced"]],
        ["at the top of the file", "B:int", ["/File"]],
    ])("gives the imports for code %s", (_case, code, expected) => {
        const line = lineOf(code);
        expect(moduleImportsAround(TEXT, line, line).map(({ path }) => path)).toEqual(expected);
    });

    it("keeps the line numbers of the file, and takes the outermost line of the range", () => {
        expect(moduleImportsAround(TEXT, lineOf("Print"), lineOf("Sibling :=")).map(({ path, startLine }) => [path, startLine])).toEqual([
            ["/File", 0],
            ["/Outer", 2],
        ]);
    });

    it("gives a blank line the imports of the body that it is in", () => {
        expect(moduleImportsAround(TEXT, 3, 3).map(({ path }) => path)).toEqual(["/File", "/Outer"]);
    });
});
