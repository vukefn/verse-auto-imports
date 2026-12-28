import { ImportSuggestionExtractor } from "../ImportSuggestionExtractor";
import { ImportFormatter } from "../ImportFormatter";
import * as vscode from "vscode";

describe("ImportSuggestionExtractor", () => {
    let extractor: ImportSuggestionExtractor;
    let formatter: ImportFormatter;

    /**
     * A diagnostic carries a range in the real API, and extraction reads its
     * start position, so a fixture without one exercises nothing the extension
     * ever sees.
     */
    const diag = (message: string, line = 0, character = 0): vscode.Diagnostic =>
        ({ message, range: new vscode.Range(new vscode.Position(line, character), new vscode.Position(line, character + 1)) }) as vscode.Diagnostic;

    beforeEach(() => {
        formatter = new ImportFormatter();
        extractor = new ImportSuggestionExtractor(formatter);
    });

    describe("extractImportSuggestions", () => {
        it("should parse 'Did you forget to specify using { /Path }' into a high-confidence suggestion", async () => {
            const errorMessage = "This identifier is unknown. Did you forget to specify using { /Verse.org/Simulation }";

            const suggestions = await extractor.extractImportSuggestions(errorMessage);

            expect(suggestions).toHaveLength(1);
            expect(suggestions[0].importStatement).toBe("using { /Verse.org/Simulation }");
            expect(suggestions[0].source).toBe("error_message");
            expect(suggestions[0].confidence).toBe("high");
            expect(suggestions[0].modulePath).toBe("/Verse.org/Simulation");
        });

        it("should parse 'Unknown identifier with inline suggestion' into a high-confidence suggestion", async () => {
            const errorMessage = "Unknown identifier `player`. Did you forget to specify using { /Verse.org/Simulation }";

            const suggestions = await extractor.extractImportSuggestions(errorMessage);

            expect(suggestions).toHaveLength(1);
            expect(suggestions[0].importStatement).toBe("using { /Verse.org/Simulation }");
            expect(suggestions[0].confidence).toBe("high");
            expect(suggestions[0].description).toBe("Import player from /Verse.org/Simulation");
        });

        it("should ignore 'set' assignment suggestions", async () => {
            const errorMessage = "This variable can only be modified with 'set'. Did you mean to write 'set Foo.Bar = 1'?";

            const suggestions = await extractor.extractImportSuggestions(errorMessage);

            expect(suggestions).toHaveLength(0);
        });

        it("should return one suggestion per qualified option in a 'Did you mean any of' list", async () => {
            const errorMessage = "Unknown identifier `thing`. Did you mean any of:\nModuleA.thing\nModuleB.thing";

            const suggestions = await extractor.extractImportSuggestions(errorMessage);

            expect(suggestions.map((s) => s.importStatement)).toEqual(["using { ModuleA }", "using { ModuleB }"]);
            expect(suggestions.every((s) => s.confidence === "high")).toBe(true);
        });

        it("should drop bare identifier options from 'Did you mean any of' lists", async () => {
            // Real compiler shape (Script Error 3506): the option list echoes a
            // local definition (`item`) that is not importable.
            const errorMessage = "Unknown identifier `item`. Did you mean any of:\nInventoryModule.item\nitem";

            const suggestions = await extractor.extractImportSuggestions(errorMessage);

            expect(suggestions).toHaveLength(1);
            expect(suggestions[0].importStatement).toBe("using { InventoryModule }");
            expect(suggestions.map((s) => s.importStatement)).not.toContain("using { item }");
        });

        it("should return nothing when every 'Did you mean any of' option is a bare identifier", async () => {
            const errorMessage = "Unknown identifier `item`. Did you mean any of:\nitem\nother";

            const suggestions = await extractor.extractImportSuggestions(errorMessage);

            expect(suggestions).toHaveLength(0);
        });

        it("should return one suggestion per path in a 'Did you forget to specify one of' list", async () => {
            const errorMessage = "Unknown identifier `thing`. Did you forget to specify one of:\nusing { /GameA/Combat }\nusing { /GameB/Combat }";

            const suggestions = await extractor.extractImportSuggestions(errorMessage);

            expect(suggestions.map((s) => s.importStatement)).toEqual(["using { /GameA/Combat }", "using { /GameB/Combat }"]);
            expect(suggestions.every((s) => s.confidence === "high")).toBe(true);
        });

        describe("with a configured mapping for vector3 (#535)", () => {
            const VERSE = "/Verse.org/SpatialMath";
            const TEMPORARY = "/UnrealEngine.com/Temporary/SpatialMath";
            const USED_INSIDE = "Used inside class /mygame@fortnite.com/mygame/p.";

            const configure = (mapping: unknown): void => {
                (vscode.workspace.getConfiguration as jest.Mock).mockReturnValueOnce(mappingConfig(mapping));
            };
            const mappingConfig = (mapping: unknown) => ({
                get: jest.fn().mockImplementation((key: string, defaultValue?: unknown) => (key === "behavior.ambiguousImports" ? mapping : defaultValue)),
                update: jest.fn().mockResolvedValue(undefined),
            });

            afterEach(() => {
                // Drops a queued config that the extraction did not read.
                const getConfiguration = vscode.workspace.getConfiguration as jest.Mock;
                const original = getConfiguration.getMockImplementation();
                getConfiguration.mockReset();
                getConfiguration.mockImplementation(original);
            });

            const ONE_OF = `Unknown identifier \`vector3\`.\n${USED_INSIDE}\n Did you forget to specify one of:\nusing { ${VERSE} }\nusing { ${TEMPORARY} }`;
            const SINGLE = `Unknown identifier \`vector3\`.\n${USED_INSIDE}\n Did you forget to specify using { ${VERSE} }`;

            it("puts the mapped path before the other paths in the message", async () => {
                configure({ vector3: TEMPORARY });

                const suggestions = await extractor.extractImportSuggestions(ONE_OF);

                expect(suggestions.map((s) => [s.importStatement, s.isConfigured])).toEqual([
                    [`using { ${TEMPORARY} }`, true],
                    [`using { ${VERSE} }`, undefined],
                ]);
            });

            it.each([
                ["one of two paths", ONE_OF, "/mygame@fortnite.com/mygame/Stale", [VERSE, TEMPORARY]],
                ["an exact path", ONE_OF, "SpatialMath", [VERSE, TEMPORARY]],
                ["a single path", SINGLE, TEMPORARY, [VERSE]],
            ])("ignores a mapping that is not %s in the message", async (_name, message, mapped, paths) => {
                configure({ vector3: mapped });

                const suggestions = await extractor.extractImportSuggestions(message);

                expect(suggestions.map((s) => s.importStatement)).toEqual(paths.map((path) => `using { ${path} }`));
                expect(suggestions.some((s) => s.isConfigured)).toBe(false);
            });

            it("keeps the mapping when the message states relative paths", async () => {
                configure({ probe: "/mygame@fortnite.com/mygame/Systems" });

                const [first] = await extractor.extractImportSuggestions("Unknown identifier `probe`. Did you mean any of:\nSystems.probe\nFeatures.probe");

                expect(first).toMatchObject({ importStatement: "using { /mygame@fortnite.com/mygame/Systems }", isConfigured: true });
            });

            it("ignores a mapping that matches neither the relative nor the absolute paths in the message", async () => {
                configure({ Combat: "/mygame@fortnite.com/mygame/Stale" });

                const suggestions = await extractor.extractImportSuggestions(
                    "Unknown identifier `Combat`. Did you mean any of:\nSystems.Combat\nFeatures.Combat\nor did you forget to specify one of:\nusing { /mygame@fortnite.com/GameA }\nusing { /mygame@fortnite.com/GameB }",
                );

                expect(suggestions.length).toBeGreaterThan(1);
                expect(suggestions.some((s) => s.isConfigured)).toBe(false);
            });

            it.each([[{ vector3: 5 }], [{ vector3: " " }], [null]])("ignores the unusable mapping %j", async (mapping) => {
                configure(mapping);

                const suggestions = await extractor.extractImportSuggestions(SINGLE);

                expect(suggestions.map((s) => s.importStatement)).toEqual([`using { ${VERSE} }`]);
            });
        });

        it.each(["toString", "valueOf"])("should not read the inherited method %s as a mapping (#535)", async (identifier) => {
            await expect(extractor.extractImportSuggestions(`Unknown identifier \`${identifier}\`.\nUsed inside function /mygame@fortnite.com/mygame/F.\n`)).resolves.toEqual([]);
        });

        describe("types that several imported modules declare (#535)", () => {
            const TWO_TYPES = "Identifier vector3 could be one of many types: (/Verse.org/SpatialMath:)vector3 or (/UnrealEngine.com/Temporary/SpatialMath:)vector3";
            const names = (message: string): string[] => extractor.extractQualifiedNameSuggestions(message).map(({ qualifiedName }) => qualifiedName);

            it("suggests no import, because the modules are already imported", async () => {
                expect(await extractor.extractImportSuggestions(TWO_TYPES)).toEqual([]);
            });

            it("suggests the qualified name of each of two types", () => {
                expect(names(TWO_TYPES)).toEqual(["(/Verse.org/SpatialMath:)vector3", "(/UnrealEngine.com/Temporary/SpatialMath:)vector3"]);
            });

            it("suggests the qualified name of each of three types", () => {
                const message =
                    "Identifier vector3 could be one of many types: (/Verse.org/SpatialMath:)vector3, (/UnrealEngine.com/Temporary/SpatialMath:)vector3, or (/mygame@fortnite.com/mygame:)vector3";

                expect(names(message)).toEqual(["(/Verse.org/SpatialMath:)vector3", "(/UnrealEngine.com/Temporary/SpatialMath:)vector3", "(/mygame@fortnite.com/mygame:)vector3"]);
            });

            it("drops an option that does not qualify the identifier", () => {
                expect(names("Identifier vector3 could be one of many types: vector3 or (/A:)vector2 or (/B:)vector3")).toEqual(["(/B:)vector3"]);
            });

            it("suggests nothing for another message", () => {
                expect(names("Unknown identifier `vector3`. Did you forget to specify using { /Verse.org/SpatialMath }")).toEqual([]);
            });
        });

        it("should infer the module path from a single 'Did you mean Module.Member' suggestion", async () => {
            // The asset-import case: the import must not embed the asset name
            const errorMessage = "Unknown identifier `image2`. Did you mean Folder1.image2";

            const suggestions = await extractor.extractImportSuggestions(errorMessage);

            expect(suggestions).toHaveLength(1);
            expect(suggestions[0].importStatement).toBe("using { Folder1 }");
            expect(suggestions[0].confidence).toBe("high");
        });

        it("should prefer a configured ambiguous mapping over the inferred 'Did you mean' path", async () => {
            (vscode.workspace.getConfiguration as jest.Mock).mockReturnValueOnce({
                get: jest.fn().mockImplementation((key: string, defaultValue?: unknown) => {
                    if (key === "behavior.ambiguousImports") {
                        return { player: "/Verse.org/Simulation" };
                    }
                    return defaultValue;
                }),
                update: jest.fn().mockResolvedValue(undefined),
            });
            const errorMessage = "Unknown identifier `player`. Did you mean SomeModule.player";

            const suggestions = await extractor.extractImportSuggestions(errorMessage);

            expect(suggestions).toHaveLength(1);
            expect(suggestions[0].importStatement).toBe("using { /Verse.org/Simulation }");
            expect(suggestions[0].description).toBe("Configured import for player");
        });

        it("should resolve a bare unknown identifier from a configured ambiguous mapping", async () => {
            (vscode.workspace.getConfiguration as jest.Mock).mockReturnValueOnce({
                get: jest.fn().mockImplementation((key: string, defaultValue?: unknown) => {
                    if (key === "behavior.ambiguousImports") {
                        return { vector3: "/UnrealEngine.com/Temporary/SpatialMath" };
                    }
                    return defaultValue;
                }),
                update: jest.fn().mockResolvedValue(undefined),
            });

            const suggestions = await extractor.extractImportSuggestions("Unknown identifier `vector3`");

            expect(suggestions).toHaveLength(1);
            expect(suggestions[0].importStatement).toBe("using { /UnrealEngine.com/Temporary/SpatialMath }");
            expect(suggestions[0].description).toBe("Configured import for vector3");
        });

        it("should return nothing for a bare unknown identifier when no ambiguous mapping is configured", async () => {
            const suggestions = await extractor.extractImportSuggestions("Unknown identifier `vector3`");

            expect(suggestions).toHaveLength(0);
        });

        it("should return nothing for messages without import-related content", async () => {
            const suggestions = await extractor.extractImportSuggestions("Expected expression after operator");

            expect(suggestions).toHaveLength(0);
        });

        it("should drop a 'Did you mean' suggestion with trailing sentence punctuation", async () => {
            // Regression #130: the trailing period used to create an empty last
            // segment, so the split went one level too deep and produced
            // `using { Economy.Shop }` where `using { Economy }` is correct.
            const errorMessage = "Unknown identifier `Shop`. Did you mean Economy.Shop.";

            const suggestions = await extractor.extractImportSuggestions(errorMessage);

            expect(suggestions).toHaveLength(0);
        });

        it("should drop a 'Did you mean' suggestion that is prose rather than a path", async () => {
            // Regression #130: this used to produce `using { to use Bar }`
            const errorMessage = "Unknown identifier `Foo`. Did you mean to use Bar.Baz instead?";

            const suggestions = await extractor.extractImportSuggestions(errorMessage);

            expect(suggestions).toHaveLength(0);
        });

        it("should drop a prose 'Did you mean' suggestion without an unknown-identifier prefix", async () => {
            // Regression #130: this used to produce `using { Self }`
            const errorMessage = "This call is invalid. Did you mean Self.Widget?";

            const suggestions = await extractor.extractImportSuggestions(errorMessage);

            expect(suggestions).toHaveLength(0);
        });

        it("should offer every candidate when a message mixes an option list with a using list", async () => {
            // The compiler joins the two lists inline, so the last same-package
            // path shares its line with the joiner.
            const errorMessage =
                "Unknown identifier `Thing`.\nUsed inside module /mygame@fortnite.com/mygame/Scripts.\n Did you mean any of: \nRel1.Thing\nRel2.Thing or did you forget to specify one of:\nusing { /GameA/M }\nusing { /GameB/M }";

            const suggestions = await extractor.extractImportSuggestions(errorMessage);

            expect(suggestions.map((s) => s.importStatement)).toEqual(["using { Rel1 }", "using { Rel2 }", "using { /GameA/M }", "using { /GameB/M }"]);
        });

        it("should offer both candidates when a message mixes a single suggestion with a single using path", async () => {
            const errorMessage = "Unknown identifier `Thing`.\nUsed inside module /mygame@fortnite.com/mygame/Scripts.\n Did you mean Rel1.Thing or did you forget to specify using { /GameA/M }";

            const suggestions = await extractor.extractImportSuggestions(errorMessage);

            expect(suggestions.map((s) => s.importStatement)).toEqual(["using { Rel1 }", "using { /GameA/M }"]);
        });

        it("should offer every candidate when an option list is mixed with a single using path", async () => {
            const errorMessage = "Unknown identifier `Thing`. Did you mean any of: \nRel1.Thing\nRel2.Thing or did you forget to specify using { /GameA/M }";

            const suggestions = await extractor.extractImportSuggestions(errorMessage);

            expect(suggestions.map((s) => s.importStatement)).toEqual(["using { Rel1 }", "using { Rel2 }", "using { /GameA/M }"]);
        });

        it("should offer every candidate when a single suggestion is mixed with a using list", async () => {
            const errorMessage = "Unknown identifier `Thing`. Did you mean Rel1.Thing or did you forget to specify one of:\nusing { /GameA/M }\nusing { /GameB/M }";

            const suggestions = await extractor.extractImportSuggestions(errorMessage);

            expect(suggestions.map((s) => s.importStatement)).toEqual(["using { Rel1 }", "using { /GameA/M }", "using { /GameB/M }"]);
        });

        it("should read a mixed message the same way whichever case the joiner uses", async () => {
            const errorMessage = "Unknown identifier `Thing`. Did you mean Rel1.Thing or Did you forget to specify using { /GameA/M }";

            const suggestions = await extractor.extractImportSuggestions(errorMessage);

            expect(suggestions.map((s) => s.importStatement)).toEqual(["using { Rel1 }", "using { /GameA/M }"]);
        });

        it("should read a mixed message with both lists the same way whichever case the joiner uses", async () => {
            const errorMessage = "Unknown identifier `Thing`. Did you mean any of: \nRel1.Thing\nRel2.Thing or Did you forget to specify one of:\nusing { /GameA/M }\nusing { /GameB/M }";

            const suggestions = await extractor.extractImportSuggestions(errorMessage);

            expect(suggestions.map((s) => s.importStatement)).toEqual(["using { Rel1 }", "using { Rel2 }", "using { /GameA/M }", "using { /GameB/M }"]);
        });

        it("should keep the using path of a mixed message whose same-package option is a bare identifier", async () => {
            const errorMessage = "Unknown identifier `Thing`. Did you mean Thing or did you forget to specify using { /GameA/M }";

            const suggestions = await extractor.extractImportSuggestions(errorMessage);

            expect(suggestions.map((s) => s.importStatement)).toEqual(["using { /GameA/M }"]);
        });

        it("should drop prose lines trailing a 'Did you mean any of' option list", async () => {
            // Regression #130: the trailing sentence used to become an option
            const errorMessage = "Unknown identifier `Combat`. Did you mean any of: \nSystems.Combat\nFeatures.Combat\nUsed inside module /mygame@fortnite.com/mygame/Scripts.";

            const suggestions = await extractor.extractImportSuggestions(errorMessage);

            expect(suggestions.map((s) => s.importStatement)).toEqual(["using { Systems }", "using { Features }"]);
        });
    });

    describe("extractImportsFromDiagnostics", () => {
        it("should ignore 'set' assignment suggestions instead of extracting garbage paths", async () => {
            // Regression: the greedy "Did you mean" fallback used to extract
            // "to write 'set Foo" from this message.
            const { paths } = await extractor.extractImportsFromDiagnostics([diag("This variable can only be modified with 'set'. Did you mean to write 'set Foo.Bar = 1'?")]);

            expect(paths).toEqual([]);
        });

        it("should extract the path from a single 'Did you forget to specify' message", async () => {
            const { paths } = await extractor.extractImportsFromDiagnostics([diag("This identifier is unknown. Did you forget to specify using { /Verse.org/Simulation }")]);

            expect(paths).toEqual(["/Verse.org/Simulation"]);
        });

        it("should extract the path from an unknown identifier with inline suggestion", async () => {
            const { paths } = await extractor.extractImportsFromDiagnostics([diag("Unknown identifier `player`. Did you forget to specify using { /Verse.org/Simulation }")]);

            expect(paths).toEqual(["/Verse.org/Simulation"]);
        });

        it("should not bulk-add the candidates of a 'Did you forget to specify one of' message", async () => {
            // Ambiguous candidates need a user choice via the quick-fix menu;
            // importing all of them at once would create a name collision.
            const { paths } = await extractor.extractImportsFromDiagnostics([diag("Unknown identifier `thing`. Did you forget to specify one of:\nusing { /GameA/Combat }\nusing { /GameB/Combat }")]);

            expect(paths).toEqual([]);
        });

        it("should not bulk-add the candidates of a 'could be one of many types' message", async () => {
            const { paths } = await extractor.extractImportsFromDiagnostics([
                diag("Identifier vector3 could be one of many types: (/Verse.org/SpatialMath:)vector3 or (/UnrealEngine.com/Temporary/SpatialMath:)vector3"),
            ]);

            expect(paths).toEqual([]);
        });

        it("should not add candidates from a 'Did you mean any of' list", async () => {
            const { paths } = await extractor.extractImportsFromDiagnostics([diag("Unknown identifier `thing`. Did you mean any of:\nModuleA.thing\nModuleB.thing")]);

            expect(paths).toEqual([]);
        });

        it("should not bulk-add the candidates of a message mixing an option list with a using list", async () => {
            const { paths } = await extractor.extractImportsFromDiagnostics([
                diag("Unknown identifier `Thing`. Did you mean any of: \nRel1.Thing\nRel2.Thing or did you forget to specify one of:\nusing { /GameA/M }\nusing { /GameB/M }"),
            ]);

            expect(paths).toEqual([]);
        });

        it("should not bulk-add the candidates of a message mixing a single suggestion with a single using path", async () => {
            const { paths } = await extractor.extractImportsFromDiagnostics([diag("Unknown identifier `Thing`. Did you mean Rel1.Thing or did you forget to specify using { /GameA/M }")]);

            expect(paths).toEqual([]);
        });

        it("should add the one path of a mixed message whose same-package option is a bare identifier", async () => {
            // One importable candidate left is unambiguous, so Optimize adds it -
            // the same treatment a "Did you mean any of" list gets when its only
            // other option is a bare local definition.
            const { paths } = await extractor.extractImportsFromDiagnostics([diag("Unknown identifier `Thing`. Did you mean Thing or did you forget to specify using { /GameA/M }")]);

            expect(paths).toEqual(["/GameA/M"]);
        });

        it("should not bulk-add the using path of a mixed message whose joiner capitalizes 'Did'", async () => {
            // This spelling reaches UNKNOWN_WITH_SUGGESTION, which reads the
            // joined tail as the whole message and offers the using path alone.
            const { paths } = await extractor.extractImportsFromDiagnostics([diag("Unknown identifier `Thing`. Did you mean Rel1.Thing or Did you forget to specify using { /GameA/M }")]);

            expect(paths).toEqual([]);
        });

        it("should extract the inferred module path from a 'Did you mean Module.Member' message", async () => {
            // The asset-import case: `using { Folder1 }`, never `using { Folder1.image2 }`
            const { paths } = await extractor.extractImportsFromDiagnostics([diag("Unknown identifier `image2`. Did you mean Folder1.image2")]);

            expect(paths).toEqual(["Folder1"]);
        });

        it("should not extract a path from a 'Did you mean' suggestion with trailing punctuation", async () => {
            // Regression #130: this used to add "Economy.Shop" instead of "Economy"
            const { paths } = await extractor.extractImportsFromDiagnostics([diag("Unknown identifier `Shop`. Did you mean Economy.Shop.")]);

            expect(paths).toEqual([]);
        });

        it("should deduplicate paths across diagnostics and skip unrelated ones", async () => {
            const { paths } = await extractor.extractImportsFromDiagnostics([
                diag("Unknown identifier `button_device`. Did you forget to specify using { /Fortnite.com/Devices }"),
                diag("Unknown identifier `creative_device`. Did you forget to specify using { /Fortnite.com/Devices }"),
                diag("This variable can only be modified with 'set'. Did you mean to write 'set Foo.Bar = 1'?"),
                diag("Expected expression after operator"),
            ]);

            expect(paths).toEqual(["/Fortnite.com/Devices"]);
        });

        // Placement reads these to tell a pinned import the compiler is
        // reporting on from one that already resolves, so a path that arrives
        // without its position is placed by the written order alone.
        it("reports the start position of every diagnostic that asked for a path", async () => {
            const { diagnosticPositionsByPath } = await extractor.extractImportsFromDiagnostics([
                diag("Unknown identifier `button_device`. Did you forget to specify using { /Fortnite.com/Devices }", 12, 5),
                diag("Unknown identifier `creative_device`. Did you forget to specify using { /Fortnite.com/Devices }", 30),
                diag("Unknown identifier `player`. Did you forget to specify using { /Verse.org/Simulation }", 7, 21),
            ]);

            expect(diagnosticPositionsByPath.get("/Fortnite.com/Devices")).toEqual([
                { line: 12, character: 5 },
                { line: 30, character: 0 },
            ]);
            expect(diagnosticPositionsByPath.get("/Verse.org/Simulation")).toEqual([{ line: 7, character: 21 }]);
        });

        it("records no position for a message it declines to import from", async () => {
            const { diagnosticPositionsByPath } = await extractor.extractImportsFromDiagnostics([
                diag("Unknown identifier `thing`. Did you forget to specify one of:\nusing { /GameA/Combat }\nusing { /GameB/Combat }", 4),
            ]);

            expect(diagnosticPositionsByPath.size).toBe(0);
        });
    });
});
