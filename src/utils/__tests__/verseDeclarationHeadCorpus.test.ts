import { ProjectPathScanner } from "../../services/ProjectPathScanner";
import { DeclarationHead, matchDeclarationHead } from "../verseDeclarationHead";

/**
 * One probe corpus for the declaration-head matcher and for the project scan
 * that reads it, so the scan cannot quietly re-decide the grammar.
 *
 * Each probe is asserted twice: once that the matcher's answer is the
 * language's, cited below to the compiler grammar or to a compile-validated
 * book test, and once that the scan reports what its own policy says about that
 * answer. The two are independent: a probe whose head is wrong fails the first,
 * and a scan that re-decides the grammar for itself fails the second.
 */

const scanner = new ProjectPathScanner(
    { appendLine: jest.fn() } as unknown as ConstructorParameters<typeof ProjectPathScanner>[0],
    {} as unknown as ConstructorParameters<typeof ProjectPathScanner>[1],
);

/** The part of a head the scan's policy turns on. */
interface HeadShape {
    name: string;
    keyword: DeclarationHead["keyword"];
    operator: DeclarationHead["operator"];
    hasParams: boolean;
    hasReceiver: boolean;
}

function shapeOf(head: DeclarationHead | null): HeadShape | null {
    return head && { name: head.name, keyword: head.keyword, operator: head.operator, hasParams: head.params !== null, hasReceiver: head.receiver !== null };
}

/** The names the project scan records, in the order it records them. */
function scannedNames(source: string): string[] {
    return scanner.extractDeclarations(source, "declarations.verse").map((node) => node.name);
}

interface Probe {
    /** What the construct is, phrased as the rule it tests. */
    name: string;
    source: string;
    /** The head the language gives this line. */
    head: HeadShape;
    /**
     * Whether the project scan records the declared name.
     *
     * Written out rather than computed from the scan's policy: an oracle that
     * recomputes what it is checking agrees with the bug.
     */
    scanned: boolean;
}

const probes: Probe[] = [
    {
        // ProjectPathScanner allowed one specifier group after `enum` where it
        // allowed any number after `class`. Two are `assert_valid` at book
        // Tests/CompatibilityConstraints.versetest:1147.
        name: "an enum takes as many specifier groups on its keyword as a class does",
        source: "Colour<public> := enum<open><persistable>:\n",
        head: { name: "Colour", keyword: "enum", operator: ":=", hasParams: false, hasReceiver: false },
        scanned: true,
    },
    {
        name: "an enum with one keyword specifier is the same rule",
        source: "Colour<public> := enum<open>:\n",
        head: { name: "Colour", keyword: "enum", operator: ":=", hasParams: false, hasReceiver: false },
        scanned: true,
    },
    {
        // ProjectPathScanner's enum required a `:`, so a braced body was
        // dropped. Braced enums are book Tests/Any.versetest:5 and
        // Tests/Attributes/available.versetest:40.
        name: "an enum body opens with a brace as readily as with a colon",
        source: "Colour<public> := enum<open> { A, B }\n",
        head: { name: "Colour", keyword: "enum", operator: ":=", hasParams: false, hasReceiver: false },
        scanned: true,
    },
    {
        // `\([^)]*\)` cannot cross the inner `)`, so ProjectPathScanner dropped
        // the whole declaration. `Paren := '(' List ')' Space` makes a parameter
        // an expression, so the list nests to any depth and must be walked.
        name: "a parameter list nests, and is walked rather than matched",
        source: "GetComponent<public>(component_type:castable_subtype(component))<transacts>:void = external {}\n",
        head: { name: "GetComponent", keyword: null, operator: ":", hasParams: true, hasReceiver: false },
        scanned: true,
    },
    {
        name: "a module-scope function ending in `= external` has a parameter list",
        source: "GetColor<public>()<transacts>:vector3 = external {}\n",
        head: { name: "GetColor", keyword: null, operator: ":", hasParams: true, hasReceiver: false },
        scanned: true,
    },
    {
        name: "a type-parameter list precedes the declaration keyword",
        source: "Pair<public>(t:subtype(comparable)) := class:\n",
        head: { name: "Pair", keyword: "class", operator: ":=", hasParams: true, hasReceiver: false },
        scanned: true,
    },
    {
        // The receiver is walked for its matching `)` like any other paren group.
        name: "a receiver-style extension method is a declaration of its own name",
        source: "(Prop:creative_prop).Method<public>()<transacts>:void = external {}\n",
        head: { name: "Method", keyword: null, operator: ":", hasParams: true, hasReceiver: true },
        scanned: true,
    },
    {
        // `ProjectPathScanner.declarationType` says why. The test below this
        // corpus carries the scan's reading in full.
        name: "an unclosed parameter list is a head that the scan reads as a statement",
        source: "WrapFunc<public>(\n",
        head: { name: "WrapFunc", keyword: null, operator: "(", hasParams: false, hasReceiver: false },
        scanned: false,
    },
    {
        // A keyword that only prefixes the identifier opens no body, so the
        // line declares a variable - and is not dropped either, which is the
        // other way this has been got wrong.
        name: "a keyword that merely prefixes an identifier declares no type",
        source: "Items<public> := classify_items(X)\n",
        head: { name: "Items", keyword: null, operator: ":=", hasParams: false, hasReceiver: false },
        scanned: true,
    },
    {
        name: "a class takes stacked keyword specifiers and a superclass list",
        source: "Thing<public> := class<abstract><castable>(base_device):\n",
        head: { name: "Thing", keyword: "class", operator: ":=", hasParams: false, hasReceiver: false },
        scanned: true,
    },
    {
        name: "a class body opens with a brace",
        source: "Thing<public> := class { }\n",
        head: { name: "Thing", keyword: "class", operator: ":=", hasParams: false, hasReceiver: false },
        scanned: true,
    },
    {
        // Four groups, as Epic ships in its Verse digest.
        name: "specifier groups stack without bound",
        source: "Point<public> := struct<concrete><computes><persistable><uht_comparable>:\n",
        head: { name: "Point", keyword: "struct", operator: ":=", hasParams: false, hasReceiver: false },
        scanned: true,
    },
    {
        name: "an interface is the same head as a class",
        source: "Shape<public> := interface<epic_internal>:\n",
        head: { name: "Shape", keyword: "interface", operator: ":=", hasParams: false, hasReceiver: false },
        scanned: true,
    },
    {
        name: "a module declares with a colon",
        source: "Inner<public> := module:\n",
        head: { name: "Inner", keyword: "module", operator: ":=", hasParams: false, hasReceiver: false },
        scanned: true,
    },
    {
        // The brace opens on the line below, which is the only reason a head
        // ending at the line end is a declaration and not a fragment.
        name: "a module whose brace opens on the next line is still a module",
        source: "Inner<public> := module\n{\n}\n",
        head: { name: "Inner", keyword: "module", operator: ":=", hasParams: false, hasReceiver: false },
        scanned: true,
    },
    {
        name: "an external instance is a typed name, not a keyword declaration",
        source: "image1<public>:texture = external {}\n",
        head: { name: "image1", keyword: null, operator: ":", hasParams: false, hasReceiver: false },
        scanned: true,
    },
    {
        name: "a typed constant declares a variable",
        source: "Score<public>:int = 0\n",
        head: { name: "Score", keyword: null, operator: ":", hasParams: false, hasReceiver: false },
        scanned: true,
    },
    {
        name: "an inferred constant declares a variable",
        source: "Total<public> := 5\n",
        head: { name: "Total", keyword: null, operator: ":=", hasParams: false, hasReceiver: false },
        scanned: true,
    },
];

describe("the one declaration-head grammar", () => {
    for (const probe of probes) {
        it(`${probe.name}: the head is the language's answer`, () => {
            expect(shapeOf(matchDeclarationHead(probe.source.split("\n")[0].trim()))).toEqual(probe.head);
        });
    }
});

describe("the project scan reads that grammar and adds only its own policy", () => {
    for (const probe of probes) {
        it(`${probe.name}: the scan reports what its policy says, and nothing else`, () => {
            expect(scannedNames(probe.source)).toEqual(probe.scanned ? [probe.head.name] : []);
        });
    }
});

describe("a statement inside a function body declares nothing", () => {
    // The realistic shape behind the unclosed-parameter-list probe: project
    // source holds statements, and a call wrapping across lines opens a `(`
    // that its own line never closes.
    const source = ["my_device<public> := class(creative_device):", "    OnBegin<override>()<suspends>:void=", "        SpawnProp(", "            Asset,", "            Position)", ""].join("\n");

    it("the project scan records the class and its method, and neither line of the call", () => {
        expect(scanner.extractDeclarations(source, "declarations.verse").map((node) => `${node.type}:${node.name}`)).toEqual(["class:my_device", "function:OnBegin"]);
    });
});
