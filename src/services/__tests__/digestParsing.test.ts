import { parseDigestContent, rootDomainForDigestFile } from "../digestParsing";

/**
 * Unit tests for the pure digest-parsing logic shared by the build-time
 * precompiler and the runtime fallback parser.
 *
 * These exercise parseDigestContent / rootDomainForDigestFile directly, so they
 * run under Jest without the VS Code runtime or filesystem access. Fixtures
 * reproduce the real declaration shapes from the 41.10 digest files (issue #97).
 */
describe("rootDomainForDigestFile", () => {
    it("maps each bundled digest file to its root module domain", () => {
        expect(rootDomainForDigestFile("Fortnite.digest.verse")).toBe("/Fortnite.com");
        expect(rootDomainForDigestFile("UnrealEngine.digest.verse")).toBe("/UnrealEngine.com");
        expect(rootDomainForDigestFile("Verse.digest.verse")).toBe("/Verse.org");
    });

    it("is case-insensitive and returns empty for unknown files", () => {
        expect(rootDomainForDigestFile("FORTNITE.DIGEST.VERSE")).toBe("/Fortnite.com");
        expect(rootDomainForDigestFile("Assets.digest.verse")).toBe("");
    });
});

describe("parseDigestContent - module path resolution", () => {
    it("prefers an explicit '# Module import path:' comment over the root domain", () => {
        const digest = ["# Module import path: /Some.custom/Path", "Chat<public> := module:"].join("\n");

        const { entries } = parseDigestContent(digest, "/Fortnite.com");

        expect(entries["Chat"][0].modulePath).toBe("/Some.custom/Path");
    });

    it("resolves a comment-less top-level module against the file's root domain", () => {
        const digest = ["Devices<public> := module:", "    button_device<public> := class<concrete>(creative_device_base):"].join("\n");

        const { entries } = parseDigestContent(digest, "/Fortnite.com");

        expect(entries["Devices"][0].modulePath).toBe("/Fortnite.com/Devices");
        expect(entries["button_device"][0].modulePath).toBe("/Fortnite.com/Devices");
    });

    it("resolves a nested module from its own indented comment", () => {
        const digest = [
            "# Module import path: /Verse.org/Simulation",
            "Simulation<public> := module:",
            "    # Module import path: /Verse.org/Simulation/Tags",
            "    Tags<public> := module:",
            "        tag<public> := class<concrete>(base):",
        ].join("\n");

        const { entries } = parseDigestContent(digest, "/Verse.org");

        expect(entries["Simulation"][0].modulePath).toBe("/Verse.org/Simulation");
        expect(entries["Tags"][0].modulePath).toBe("/Verse.org/Simulation/Tags");
        expect(entries["tag"][0].modulePath).toBe("/Verse.org/Simulation/Tags");
    });

    it("resolves a scope-qualified module from its '(/path:)' prefix", () => {
        const digest = "(/Fortnite.com:)Assets<public> := module:";

        const { entries } = parseDigestContent(digest, "/Fortnite.com");

        expect(entries["Assets"][0].modulePath).toBe("/Fortnite.com/Assets");
    });

    it("applies a pending comment to the next module only, not a later comment-less module", () => {
        // The stale-path bug (issue #97): the movement_types comment must not leak
        // onto the later, comment-less Devices module.
        const digest = [
            "# Module import path: /Fortnite.com/AI/movement_types",
            "movement_types<public> := module:",
            "    Walking<public>:movement_type = external {}",
            "",
            "Devices<public> := module:",
            "    button_device<public> := class<concrete>(creative_device_base):",
        ].join("\n");

        const { entries } = parseDigestContent(digest, "/Fortnite.com");

        expect(entries["movement_types"][0].modulePath).toBe("/Fortnite.com/AI/movement_types");
        expect(entries["Devices"][0].modulePath).toBe("/Fortnite.com/Devices");
        expect(entries["button_device"][0].modulePath).toBe("/Fortnite.com/Devices");
    });

    it("attributes declarations to the parent module after a nested module's block ends", () => {
        const digest = ["Outer<public> := module:", "    Inner<public> := module:", "        inner_thing<public> := class<concrete>(base):", "    outer_thing<public> := class<concrete>(base):"].join(
            "\n",
        );

        const { entries } = parseDigestContent(digest, "/Fortnite.com");

        expect(entries["Inner"][0].modulePath).toBe("/Fortnite.com/Outer/Inner");
        expect(entries["inner_thing"][0].modulePath).toBe("/Fortnite.com/Outer/Inner");
        expect(entries["outer_thing"][0].modulePath).toBe("/Fortnite.com/Outer");
    });
});

describe("parseDigestContent - declaration recognition", () => {
    it("records '<native><public>' class and struct declarations", () => {
        const digest = [
            "Simulation<public> := module:",
            "    creative_device<native><public> := class<concrete>(creative_object_interface):",
            "    vector3<native><public> := struct<concrete><computes><persistable>:",
        ].join("\n");

        const { entries } = parseDigestContent(digest, "/Verse.org");

        expect(entries["creative_device"][0]).toMatchObject({
            modulePath: "/Verse.org/Simulation",
            type: "class",
            isPublic: true,
        });
        expect(entries["vector3"][0]).toMatchObject({
            modulePath: "/Verse.org/Simulation",
            type: "class",
            isPublic: true,
        });
    });

    it("ignores specifiers on the declaration keyword side when deciding publicness", () => {
        // <public> on the identifier makes it public; <epic_internal> on the class
        // keyword must neither grant nor revoke publicness.
        const digest = ["Simulation<public> := module:", "    agent<native><public> := class<unique><epic_internal>(entity):", "    internal_type<native> := class<epic_internal>(entity):"].join("\n");

        const { entries } = parseDigestContent(digest, "/Verse.org");

        expect(entries["agent"][0]).toMatchObject({ modulePath: "/Verse.org/Simulation", isPublic: true });
        expect(entries["internal_type"]).toBeUndefined();
    });

    it("skips class members (declarations indented inside a class body)", () => {
        const digest = [
            "Devices<public> := module:",
            "    button_device<public> := class<concrete>(creative_device_base):",
            "        Press<public>():void = external {}",
            "        Enabled<public>:logic = external {}",
        ].join("\n");

        const { entries } = parseDigestContent(digest, "/Fortnite.com");

        expect(entries["button_device"]).toBeDefined();
        expect(entries["Press"]).toBeUndefined();
        expect(entries["Enabled"]).toBeUndefined();
    });

    it("skips non-public declarations", () => {
        const digest = ["Devices<public> := module:", "    secret_device := class<concrete>(base):", "    hidden_var:logic = external {}"].join("\n");

        const { entries } = parseDigestContent(digest, "/Fortnite.com");

        expect(entries["secret_device"]).toBeUndefined();
        expect(entries["hidden_var"]).toBeUndefined();
    });

    it("records a parametric type head and skips its members", () => {
        // A parametric interface (`name<...>(t:type) := interface:`) whose parameter
        // list must not be misread as a function signature (issue #97 follow-up).
        const digest = ["Verse<public> := module:", "    subscribable<native><public>(t:type) := interface:", "        Subscribe<public>(Callback:type {_(:t):void})<transacts>:cancelable"].join("\n");

        const { entries } = parseDigestContent(digest, "/Verse.org");

        expect(entries["subscribable"][0]).toMatchObject({
            modulePath: "/Verse.org/Verse",
            type: "class",
            isPublic: true,
        });
        expect(entries["Subscribe"]).toBeUndefined();
    });

    it("pops a parametric type's body so following module-scope declarations attribute to the module", () => {
        const digest = [
            "Verse<public> := module:",
            "    event<native><public>(t:type) := class(signalable(t), awaitable(t)):",
            "        Await<public>()<suspends>:t = external {}",
            "    listenable<public>(payload:type) := interface(awaitable(payload)):",
            "        Length<public>:int = external {}",
        ].join("\n");

        const { entries } = parseDigestContent(digest, "/Verse.org");

        expect(entries["event"][0]).toMatchObject({ modulePath: "/Verse.org/Verse", type: "class" });
        expect(entries["listenable"][0]).toMatchObject({ modulePath: "/Verse.org/Verse", type: "class" });
        expect(entries["Await"]).toBeUndefined();
        expect(entries["Length"]).toBeUndefined();
    });

    it("records a parametric type head whose parameter list nests parentheses", () => {
        // A parameter constrained by `subtype(...)` closes a paren inside the
        // parameter list, so a list matched as `([^)]*)` ends at the wrong `)`.
        const digest = [
            "AgentGroup<public> := module:",
            "    agent_group<native><public>(member_info:subtype(member_info_interface)) := class<unique>(agent_group_interface(member_info)):",
            "        AddMember<public>(Agent:agent, MemberInfo:member_info)<transacts>:result(void, add_member_error) = external {}",
            "        AddMemberEvent<override><native><final>:listenable(tuple(agent, member_info)) = external {}",
        ].join("\n");

        const { entries, moduleIndex } = parseDigestContent(digest, "/Verse.org");

        expect(entries["agent_group"][0]).toMatchObject({
            modulePath: "/Verse.org/AgentGroup",
            type: "class",
            isPublic: true,
        });
        expect(entries["AddMember"]).toBeUndefined();
        expect(entries["AddMemberEvent"]).toBeUndefined();
        expect(moduleIndex["/Verse.org/AgentGroup"]).not.toContain("AddMember");
    });

    it("records a parametric type head whose parameter list nests parentheses more than one deep", () => {
        // The nesting depth is a property of the digest Epic ships, not of the
        // language, so the parameter list is walked rather than matched at a depth.
        const digest = ["Verse<public> := module:", "    deep<public>(t:subtype(container(payload(inner)))) := interface:", "        Unwrap<public>()<transacts>:t = external {}"].join("\n");

        const { entries } = parseDigestContent(digest, "/Verse.org");

        expect(entries["deep"][0]).toMatchObject({ modulePath: "/Verse.org/Verse", type: "class" });
        expect(entries["Unwrap"]).toBeUndefined();
    });

    it("still reads a function whose parameter list nests parentheses as a function", () => {
        // The balanced walk must not turn every nested-paren head into a type: only
        // `:=` plus a declaration keyword after the list makes one.
        const digest = ["Verse<public> := module:", "    MakeGroup<public>(Members:[]tuple(agent, int))<transacts>:agent_group = external {}"].join("\n");

        const { entries } = parseDigestContent(digest, "/Verse.org");

        expect(entries["MakeGroup"][0]).toMatchObject({ modulePath: "/Verse.org/Verse", type: "function" });
    });

    it("skips receiver-style extension methods", () => {
        const digest = ["Devices<public> := module:", "    (Target:agent).GetName<public>()<transacts>:string = external {}"].join("\n");

        const { entries } = parseDigestContent(digest, "/Fortnite.com");

        expect(entries["GetName"]).toBeUndefined();
    });
});

describe("parseDigestContent - deduplication and module index", () => {
    it("keeps every module that declares an identifier, in declaration order", () => {
        const digest = ["Devices<public> := module:", "    shared_thing<public> := class<concrete>(base):", "", "Other<public> := module:", "    shared_thing<public> := class<concrete>(base):"].join(
            "\n",
        );

        const { entries, moduleIndex } = parseDigestContent(digest, "/Fortnite.com");

        // Both modules can be imported to reach the name, so both are offered;
        // the first declared leads, because that is the one a caller taking a
        // single answer gets.
        expect(entries["shared_thing"].map((declaration) => declaration.modulePath)).toEqual(["/Fortnite.com/Devices", "/Fortnite.com/Other"]);
        expect(moduleIndex["/Fortnite.com/Devices"]).toContain("shared_thing");
        expect(moduleIndex["/Fortnite.com/Other"]).toContain("shared_thing");
    });

    it("keeps a name declared with different types in each module distinct", () => {
        // `Ease` is a variable in Fortnite's InterpolationTypes and a function
        // in Verse's Easing, and the quick-fix label names the type, so one
        // shared type across the paths would mislabel one of them.
        const digest = [
            "Devices<public> := module:",
            "    Ease<public>:interpolation_type = external {}",
            "",
            "Easing<public> := module:",
            "    Ease<public>(X:float)<reads>:float = external {}",
        ].join("\n");

        const { entries } = parseDigestContent(digest, "/Fortnite.com");

        expect(entries["Ease"]).toEqual([
            expect.objectContaining({ modulePath: "/Fortnite.com/Devices", type: "variable" }),
            expect.objectContaining({ modulePath: "/Fortnite.com/Easing", type: "function" }),
        ]);
    });

    it("records a module-scope overload once, not once per declaration", () => {
        // `ToString` is declared four times in its own module in the shipped
        // Verse digest. One entry per declaration would offer the identical
        // import that many times.
        const digest = [
            "Verse<public> := module:",
            "    ToString<public>(X:int)<reads>:string = external {}",
            "    ToString<public>(X:float)<reads>:string = external {}",
            "    ToString<public>(X:logic)<reads>:string = external {}",
        ].join("\n");

        const { entries } = parseDigestContent(digest, "/Verse.org");

        expect(entries["ToString"].map((declaration) => declaration.modulePath)).toEqual(["/Verse.org/Verse"]);
    });

    it("records a type as a type wherever its alias or constructor sits in the module (issue #522)", () => {
        // The 44.00 Verse digest declares the zero-argument `awaitable` alias
        // above the interface it aliases; 41.30 had them the other way round.
        const alias = "  awaitable<public>() := awaitable(void)";
        const head = "  awaitable<public>(payload: type) := interface {}";
        const typeOf = (lines: string[]) => parseDigestContent(["Concurrency<public> := module {", ...lines, "}"].join("\n"), "/Verse.org").entries["awaitable"];
        const expected = [expect.objectContaining({ modulePath: "/Verse.org/Concurrency", type: "class" })];

        expect(typeOf([alias, head])).toEqual(expected);
        expect(typeOf([head, alias])).toEqual(expected);
    });

    it("keeps the module order when a type head replaces an alias", () => {
        const digest = [
            "First<public> := module {",
            "  thing<public>() := thing(void)",
            "}",
            "Second<public> := module {",
            "  thing<public> := class {}",
            "}",
            "First<public> := module {",
            "  thing<public>(t: type) := class {}",
            "}",
        ].join("\n");

        const { entries } = parseDigestContent(digest, "/Verse.org");

        expect(entries["thing"]).toEqual([expect.objectContaining({ modulePath: "/Verse.org/First", type: "class" }), expect.objectContaining({ modulePath: "/Verse.org/Second", type: "class" })]);
    });

    it("accumulates every member of a re-opened module in the module index", () => {
        const digest = [
            "Devices<public> := module:",
            "    button_device<public> := class<concrete>(base):",
            "    creative_device<public> := class<concrete>(base):",
            "",
            "Devices<public> := module:",
            "    trigger_device<public> := class<concrete>(base):",
        ].join("\n");

        const { entries, moduleIndex } = parseDigestContent(digest, "/Fortnite.com");

        expect(moduleIndex["/Fortnite.com/Devices"]).toEqual(expect.arrayContaining(["button_device", "creative_device", "trigger_device"]));
        expect(Object.keys(entries)).toEqual(expect.arrayContaining(["button_device", "creative_device", "trigger_device"]));
    });
});

describe("parseDigestContent - 44.00 brace form (issue #524)", () => {
    // Declaration shapes copied from the 44.00 digests: a `<# #>` header,
    // `{`-opened blocks at a 2-space indent, and heads whose parent or
    // parameter list continues on later lines.
    const verseDigest = [
        "<#",
        "Copyright Epic Games, Inc. All Rights Reserved.",
        "#################################################",
        "Generated Digest of Verse API",
        "# Module import path: /Wrong.path/Header",
        "Ghost<public> := module {",
        "  phantom<public> := class {}",
        "Generated from build: ++Fortnite+Release-44.00-CL-61084164",
        "#################################################",
        "#>",
        "",
        "# Module import path: /Verse.org/Chat",
        "Chat<public> := module {",
        "  @available { MinUploadedAtFNVersion := 4000 }",
        "  # A channel that agents can chat on.",
        "  chat_channel<public><native>(member_info: subtype(member_info_interface)) := class<internal><unique><abstract>(",
        "    agent_group(member_info)",
        "  ) {",
        "    Name<public>: string = external {}",
        "",
        "    Group<public>(",
        "      Agent: agent",
        "    )<transacts>: void = external {}",
        "  }",
        "",
        "  SendMessage<public>(",
        "    Channel: chat_channel,",
        "    Message: string",
        "  ): void = external {}",
        "}",
        "",
        "# Module import path: /Verse.org/SceneGraph",
        "SceneGraph<public> := module {",
        "  entity<public><native> := class<concrete><unique><transacts><castable>(",
        "    has_tags,",
        "    @available { MinUploadedAtFNVersion := 4400 }",
        "    origin",
        "  ) {",
        "    GetComponent<public>(component_type: castable_subtype(component))<transacts><decides>: component_type",
        "    GetParent<public>()<reads><decides>: entity",
        "  }",
        "",
        "  (/Verse.org/SceneGraph:)Qualified<public> := module {",
        "    tag_view<public> := class {}",
        "  }",
        "}",
        "",
        "Verse<public> := module {",
        "  event<public><native>(t: type) := class(",
        "    signalable(t),",
        "    @available { MinUploadedAtFNVersion := 4300 }",
        "    listenable(t)",
        "  ) {",
        "    Signal<native><override>(Val: t): void",
        "",
        "    (/Verse.org/Verse/event:)Verse_event_Variance<private>(: t): tuple(t, t) = external {}",
        "  }",
        "",
        "  event<public>() := event(tuple())",
        "",
        "  awaitable<public><native>(t: type) := interface {",
        "    Await<public>()<suspends>: t",
        "  }",
        "}",
        "",
        "TopLevel<public>: int = external {}",
    ].join("\n");

    const fortniteDigest = [
        "# Module import path: /Fortnite.com/Characters",
        "Characters<public> := module {",
        "  fort_character<public><native> := interface<epic_internal><unique>(",
        "    positional,",
        "    healable,",
        "    damageable",
        "  ) {",
        "    IsCrouching<public>()<transacts><decides>: void",
        "",
        "    TeleportTo<public>(",
        "      Position: vector3,",
        "      Rotation: rotation",
        "    )<transacts><decides>: void",
        "  }",
        "",
        "  GetFortCharacter<public>(Agent: agent)<transacts><decides>: fort_character = external {}",
        "}",
    ].join("\n");

    it("keeps class kind for multi-line class and interface heads", () => {
        const verse = parseDigestContent(verseDigest, "/Verse.org").entries;
        const fortnite = parseDigestContent(fortniteDigest, "/Fortnite.com").entries;

        expect(verse["chat_channel"]).toEqual([expect.objectContaining({ type: "class", modulePath: "/Verse.org/Chat" })]);
        expect(verse["entity"]).toEqual([expect.objectContaining({ type: "class", modulePath: "/Verse.org/SceneGraph" })]);
        expect(verse["awaitable"]).toEqual([expect.objectContaining({ type: "class", modulePath: "/Verse.org/Verse" })]);
        expect(verse["event"]).toEqual([expect.objectContaining({ type: "class", modulePath: "/Verse.org/Verse" })]);
        expect(fortnite["fort_character"]).toEqual([expect.objectContaining({ type: "class", modulePath: "/Fortnite.com/Characters" })]);
    });

    it("puts no class member and no continuation line at module scope", () => {
        const verse = parseDigestContent(verseDigest, "/Verse.org").entries;
        const fortnite = parseDigestContent(fortniteDigest, "/Fortnite.com").entries;

        for (const member of ["Name", "Group", "Agent", "Channel", "Message", "GetComponent", "GetParent", "Signal", "Await", "has_tags", "origin", "signalable"]) {
            expect(verse[member]).toBeUndefined();
        }
        for (const member of ["IsCrouching", "TeleportTo", "Position", "Rotation", "positional", "healable"]) {
            expect(fortnite[member]).toBeUndefined();
        }
    });

    it("reads a module-scope function after a class body and with a multi-line parameter list", () => {
        const verse = parseDigestContent(verseDigest, "/Verse.org").entries;
        const fortnite = parseDigestContent(fortniteDigest, "/Fortnite.com").entries;

        expect(verse["SendMessage"]).toEqual([expect.objectContaining({ type: "function", modulePath: "/Verse.org/Chat" })]);
        expect(fortnite["GetFortCharacter"]).toEqual([expect.objectContaining({ type: "function", modulePath: "/Fortnite.com/Characters" })]);
    });

    it("resolves the module import path comment, the scope qualifier and the closing brace", () => {
        const { entries } = parseDigestContent(verseDigest, "/Verse.org");

        expect(entries["Chat"][0].modulePath).toBe("/Verse.org/Chat");
        expect(entries["Qualified"][0].modulePath).toBe("/Verse.org/SceneGraph/Qualified");
        expect(entries["tag_view"][0].modulePath).toBe("/Verse.org/SceneGraph/Qualified");
        expect(entries["Verse"][0].modulePath).toBe("/Verse.org/Verse");
        expect(entries["TopLevel"]).toEqual([expect.objectContaining({ type: "variable", modulePath: "/Verse.org" })]);
    });

    it("reads nothing from inside a block comment", () => {
        const { entries, moduleIndex } = parseDigestContent(verseDigest, "/Verse.org");

        expect(entries["Ghost"]).toBeUndefined();
        expect(entries["phantom"]).toBeUndefined();
        expect(Object.keys(moduleIndex).some((path) => path.startsWith("/Wrong.path"))).toBe(false);
        expect(entries["Chat"][0].modulePath).toBe("/Verse.org/Chat");
    });

    it("parses the 41.30 indented form of the same declarations to the same result", () => {
        const indentedDigest = [
            "# Copyright Epic Games, Inc. All Rights Reserved.",
            "# Module import path: /Fortnite.com/Characters",
            "Characters<public> := module:",
            "    fort_character<native><public> := interface<unique><epic_internal>(positional, healable, damageable):",
            "        IsCrouching<public>()<transacts><decides>:void",
            "",
            "        TeleportTo<public>(Position:vector3, Rotation:rotation)<transacts><decides>:void",
            "",
            "    GetFortCharacter<public>(Agent:agent)<transacts><decides>:fort_character = external {}",
        ].join("\n");

        expect(parseDigestContent(indentedDigest, "/Fortnite.com")).toEqual(parseDigestContent(fortniteDigest, "/Fortnite.com"));
    });
});
