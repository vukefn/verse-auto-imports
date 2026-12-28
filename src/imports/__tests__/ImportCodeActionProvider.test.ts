import * as vscode from "vscode";
import { ImportCodeActionProvider } from "../ImportCodeActionProvider";
import { ImportHandler } from "../ImportHandler";
import { ImportSuggestion } from "../../types";

/**
 * Drives the provider over one diagnostic whose suggestions are given rather
 * than extracted, and returns the actions it produced.
 *
 * @param message The diagnostic text. It only has to classify as an unknown
 *   identifier - the stubbed handler, not the message, supplies the suggestions.
 */
const provideFor = async (suggestions: ImportSuggestion[], message = "Unknown identifier `button_device`"): Promise<vscode.CodeAction[]> => {
    const importHandler = {
        extractImportSuggestions: jest.fn().mockResolvedValue(suggestions),
        extractQualifiedNameSuggestions: () => [],
        canMoveImportUp: () => false,
    } as unknown as ImportHandler;
    const provider = new ImportCodeActionProvider({ appendLine: jest.fn() } as unknown as vscode.OutputChannel, importHandler);

    const actions = await provider.provideCodeActions(
        { uri: { toString: () => "file:///Project/Content/Scripts/device.verse" } } as unknown as vscode.TextDocument,
        {} as unknown as vscode.Range,
        { diagnostics: [{ message, range: { start: { line: 7 } } }] } as unknown as vscode.CodeActionContext,
        {} as unknown as vscode.CancellationToken,
    );

    return actions ?? [];
};

/**
 * Regression for issue #135: the provider read quickFix.showDescriptions with a
 * fallback of true where package.json registers false. config.get returns the
 * registered default for a registered setting, so the fallback never reached
 * production - but the vscode mock returns the passed fallback, so the suite
 * exercised descriptions-on while every user saw them off.
 */
describe("ImportCodeActionProvider quick fix titles", () => {
    const suggestion = (overrides: Partial<ImportSuggestion> = {}): ImportSuggestion => ({
        importStatement: "using { /Fortnite.com/Devices }",
        source: "error_message",
        confidence: "high",
        description: "class from /Fortnite.com/Devices",
        ...overrides,
    });

    const titlesFor = async (suggestions: ImportSuggestion[]): Promise<string[]> => (await provideFor(suggestions)).map((action) => action.title);

    it("omits the description, matching the default package.json registers", async () => {
        expect(await titlesFor([suggestion()])).toEqual(["Add import: using { /Fortnite.com/Devices }"]);
    });

    it("omits the confidence indicator too", async () => {
        expect(await titlesFor([suggestion({ confidence: "low" })])).toEqual(["Add import: using { /Fortnite.com/Devices }"]);
    });

    // The writer reads behavior.importSyntax scoped to the document's folder,
    // so a labeller reading it window-scoped offers a title in one syntax and
    // inserts the other. The extractor must not be stubbed here: a stub would
    // supply the very statement under test.
    it("titles the action in the syntax the document's folder sets", async () => {
        const getConfiguration = vscode.workspace.getConfiguration as unknown as jest.Mock;
        const original = getConfiguration.getMockImplementation();
        const folder = "file:///Project/Content/Scripts/";
        getConfiguration.mockImplementation((_section: string, resource?: { toString(): string }) => ({
            get: jest.fn().mockImplementation((key: string, defaultValue?: unknown) => {
                if (key === "behavior.importSyntax") {
                    return resource?.toString().startsWith(folder) ? "dot" : "curly";
                }
                return defaultValue;
            }),
            update: jest.fn().mockResolvedValue(undefined),
            inspect: jest.fn().mockReturnValue(undefined),
        }));

        try {
            const importHandler = new ImportHandler({ appendLine: jest.fn() } as unknown as vscode.OutputChannel);
            const provider = new ImportCodeActionProvider({ appendLine: jest.fn() } as unknown as vscode.OutputChannel, importHandler);

            const actions = await provider.provideCodeActions(
                { uri: { toString: () => `${folder}device.verse` }, getText: () => "" } as unknown as vscode.TextDocument,
                {} as unknown as vscode.Range,
                {
                    diagnostics: [{ message: "Unknown identifier `player`. Did you forget to specify using { /Verse.org/Simulation }", range: { start: { line: 7, character: 3 } } }],
                } as unknown as vscode.CodeActionContext,
                {} as unknown as vscode.CancellationToken,
            );

            expect((actions ?? []).map((action) => action.title)).toEqual(["Add import: using. /Verse.org/Simulation"]);
            // The other half of the criterion: the statement handed to
            // addSingleImport is what gets written, so the title describes the
            // insertion only while these two agree.
            expect((actions ?? []).map((action) => action.command?.arguments?.[1])).toEqual(["using. /Verse.org/Simulation"]);
            // The diagnostic's start position rides along as the placement
            // evidence, so dropping either half silently loosens the span
            // test back to whole lines.
            expect((actions ?? []).map((action) => action.command?.arguments?.[2])).toEqual([{ line: 7, character: 3 }]);
        } finally {
            getConfiguration.mockReset();
            if (original) {
                getConfiguration.mockImplementation(original);
            }
        }
    });

    it("shows both once the user turns descriptions on", async () => {
        const getConfiguration = vscode.workspace.getConfiguration as unknown as jest.Mock;
        const original = getConfiguration.getMockImplementation();
        getConfiguration.mockReturnValue({
            get: jest.fn().mockImplementation((key: string, defaultValue?: unknown) => (key === "quickFix.showDescriptions" ? true : defaultValue)),
            update: jest.fn().mockResolvedValue(undefined),
        });

        try {
            expect(await titlesFor([suggestion({ confidence: "medium" })])).toEqual(["[medium confidence] Add import: using { /Fortnite.com/Devices } (class from /Fortnite.com/Devices)"]);
        } finally {
            getConfiguration.mockReset();
            if (original) {
                getConfiguration.mockImplementation(original);
            }
        }
    });
});

/**
 * `isPreferred` is what the editor applies on Ctrl+. Enter, so whichever
 * suggestion leads the list is the one a user takes without reading the rest.
 * The suggestions are stubbed here, so this pins only that the lead is what
 * gets preferred.
 */
describe("ImportCodeActionProvider preferred action", () => {
    const suggestion = (importStatement: string): ImportSuggestion => ({
        importStatement,
        source: "error_message",
        confidence: "high",
        description: `class from ${importStatement}`,
    });

    it("prefers the leading suggestion and no other", async () => {
        const actions = await provideFor([suggestion("using { /Verse.org/SpatialMath }"), suggestion("using { /UnrealEngine.com/Temporary/SpatialMath }")], "Unknown identifier `vector3`");

        expect(actions.map((action) => action.isPreferred)).toEqual([true, false]);
        expect(actions[0].title).toBe("Add import: using { /Verse.org/SpatialMath }");
    });
});

/**
 * Regression for #365: the provider took a CancellationToken and never read
 * it, so a request superseded by the next cursor move still ran the async
 * extraction once per diagnostic - work whose result VS Code discards.
 */
describe("ImportCodeActionProvider cancellation", () => {
    const driveWith = async (isCancellationRequested: boolean, diagnosticCount: number) => {
        const extractImportSuggestions = jest.fn().mockResolvedValue([]);
        const provider = new ImportCodeActionProvider(
            { appendLine: jest.fn() } as unknown as vscode.OutputChannel,
            {
                extractImportSuggestions,
                extractQualifiedNameSuggestions: () => [],
            } as unknown as ImportHandler,
        );
        const diagnostics = Array.from({ length: diagnosticCount }, () => ({
            message: "Unknown identifier `button_device`",
            range: { start: { line: 7 } },
        }));

        const actions = await provider.provideCodeActions(
            { uri: { toString: () => "file:///Project/Content/Scripts/device.verse" } } as unknown as vscode.TextDocument,
            {} as unknown as vscode.Range,
            { diagnostics } as unknown as vscode.CodeActionContext,
            { isCancellationRequested } as unknown as vscode.CancellationToken,
        );

        return { actions, extractImportSuggestions };
    };

    it("asks for all diagnostics at one time", () => {
        const extractImportSuggestions = jest.fn().mockReturnValue(new Promise(() => {}));
        const provider = new ImportCodeActionProvider(
            { appendLine: jest.fn() } as unknown as vscode.OutputChannel,
            { extractImportSuggestions, extractQualifiedNameSuggestions: () => [] } as unknown as ImportHandler,
        );
        const diagnostics = ["a", "b"].map((name) => ({ message: `Unknown identifier \`${name}\``, range: { start: { line: 7 } } }));

        void provider.provideCodeActions({} as vscode.TextDocument, {} as vscode.Range, { diagnostics } as unknown as vscode.CodeActionContext, {} as vscode.CancellationToken);

        expect(extractImportSuggestions).toHaveBeenCalledTimes(2);
    });

    it("extracts nothing once the request is cancelled", async () => {
        const { actions, extractImportSuggestions } = await driveWith(true, 3);

        expect(extractImportSuggestions).not.toHaveBeenCalled();
        expect(actions).toBeUndefined();
    });

    it("extracts for every diagnostic while the request is live", async () => {
        const { extractImportSuggestions } = await driveWith(false, 3);

        expect(extractImportSuggestions).toHaveBeenCalledTimes(3);
    });
});

describe("ImportCodeActionProvider for a type that several imported modules declare (#535)", () => {
    const VERSE = "(/Verse.org/SpatialMath:)vector3";
    const TEMPORARY = "(/UnrealEngine.com/Temporary/SpatialMath:)vector3";
    const MESSAGE = `Identifier vector3 could be one of many types: ${VERSE} or ${TEMPORARY}`;
    const RANGE = new vscode.Range(new vscode.Position(3, 13), new vscode.Position(3, 20));
    const LINE = "    Position:vector3 = vector3{}";

    const getConfiguration = vscode.workspace.getConfiguration as unknown as jest.Mock;
    const original = getConfiguration.getMockImplementation();
    const configure = (settings: Record<string, unknown>): void => {
        getConfiguration.mockImplementation(() => ({ get: (key: string, defaultValue?: unknown) => (key in settings ? settings[key] : defaultValue) }));
    };

    afterEach(() => {
        getConfiguration.mockReset();
        getConfiguration.mockImplementation(original);
    });

    const actionsFor = async (messages: string[], textAtRange = "vector3", prepare?: (handler: ImportHandler) => void): Promise<vscode.CodeAction[]> => {
        const outputChannel = { appendLine: jest.fn() } as unknown as vscode.OutputChannel;
        const handler = new ImportHandler(outputChannel);
        prepare?.(handler);
        const actions = await new ImportCodeActionProvider(outputChannel, handler).provideCodeActions(
            { uri: vscode.Uri.file("/Project/Content/device.verse"), getText: () => textAtRange, lineAt: () => ({ text: LINE }) } as unknown as vscode.TextDocument,
            RANGE,
            { diagnostics: messages.map((message) => ({ message, range: RANGE })) } as unknown as vscode.CodeActionContext,
            {} as unknown as vscode.CancellationToken,
        );
        return actions ?? [];
    };

    it("prefers the mapped import and keeps the others in the menu", async () => {
        configure({ "behavior.ambiguousImports": { vector3: "/Verse.org/SpatialMath" }, "quickFix.sortAlphabetically": true });

        const actions = await actionsFor(["Unknown identifier `vector3`.\n Did you forget to specify one of:\nusing { /UnrealEngine.com/Temporary/SpatialMath }\nusing { /Verse.org/SpatialMath }"]);

        expect(actions.map(({ title, isPreferred }) => [title, isPreferred])).toEqual([
            ["Add import: using { /Verse.org/SpatialMath }", true],
            ["Add import: using { /UnrealEngine.com/Temporary/SpatialMath }", false],
        ]);
    });

    it("replaces the identifier with a qualified name and offers no import", async () => {
        configure({ "quickFix.sortAlphabetically": false });

        const actions = await actionsFor([MESSAGE]);

        expect(actions.map(({ title }) => title)).toEqual([`Replace with ${VERSE}`, `Replace with ${TEMPORARY}`]);
        expect(actions.map(({ isPreferred }) => isPreferred)).toEqual([false, false]);
        expect(actions[0].edit).toBeUndefined();
        expect(actions[0].command?.command).toBe("verseAutoImports.replaceWithQualifiedName");
        expect(actions[0].command?.arguments?.slice(1)).toEqual([{ identifier: "vector3", qualifiedName: VERSE, position: { line: 3, character: 13 }, lineText: LINE }]);
    });

    it.each([
        ["/Verse.org/SpatialMath", [VERSE, TEMPORARY]],
        ["/UnrealEngine.com/Temporary/SpatialMath", [TEMPORARY, VERSE]],
    ])("puts the type mapped to %s first and prefers it", async (path, order) => {
        configure({ "behavior.ambiguousImports": { vector3: path }, "quickFix.sortAlphabetically": true });

        const actions = await actionsFor([MESSAGE]);

        expect(actions.map(({ title }) => title)).toEqual(order.map((name) => `Replace with ${name}`));
        expect(actions.map(({ isPreferred }) => isPreferred)).toEqual([true, false]);
    });

    it("offers nothing once other text stands at the diagnostic", async () => {
        expect(await actionsFor([MESSAGE], VERSE)).toEqual([]);
    });

    it("keeps the quick fixes of the other diagnostics when one fails", async () => {
        const titles = (
            await actionsFor(["broken", "Unknown identifier `player`. Did you forget to specify using { /Verse.org/Simulation }"], "player", (handler) => {
                const extract = handler.extractImportSuggestions.bind(handler);
                handler.extractImportSuggestions = async (message, ...rest) => {
                    if (message === "broken") {
                        throw new Error("extraction failed");
                    }
                    return extract(message, ...rest);
                };
            })
        ).map(({ title }) => title);

        expect(titles).toEqual(["Add import: using { /Verse.org/Simulation }"]);
    });
});

describe("ImportCodeActionProvider for a module that the resolver found", () => {
    const suggestion = (importStatement: string, overrides: Partial<ImportSuggestion>): ImportSuggestion => ({ importStatement, source: "error_message", confidence: "high", ...overrides });
    const owners = [suggestion("using { ShopUI }", { isOneOfSeveralOwners: true }), suggestion("using { GameUI }", { isOneOfSeveralOwners: true })];

    it("prefers none of several owners", async () => {
        const actions = await provideFor(owners);

        expect(actions.map(({ title, isPreferred }) => [title, isPreferred])).toEqual([
            ["Add import: using { ShopUI }", false],
            ["Add import: using { GameUI }", false],
        ]);
    });

    it("prefers the configured import above several owners", async () => {
        const actions = await provideFor([suggestion("using { MyUI }", { isConfigured: true }), ...owners]);

        expect(actions.map(({ isPreferred }) => isPreferred)).toEqual([true, false, false]);
    });

    it("names the module that the import goes into", async () => {
        const [action] = await provideFor([suggestion("using { Inner }", { moduleChain: ["Outer"] })]);

        expect(action.command?.command).toBe("verseAutoImports.addSingleImport");
        expect(action.command?.arguments?.slice(1)).toEqual(["using { Inner }", { line: 7, character: undefined }, ["Outer"]]);
    });
});

describe("ImportCodeActionProvider for an import that needs an import below it (#545)", () => {
    const actionsFor = async (text: string): Promise<vscode.CodeAction[]> => {
        const outputChannel = { appendLine: jest.fn() } as unknown as vscode.OutputChannel;
        const range = new vscode.Range(new vscode.Position(0, 8), new vscode.Position(0, 14));
        const message = "Unknown identifier `Random`. Did you forget to specify using { /Verse.org }";
        const actions = await new ImportCodeActionProvider(outputChannel, new ImportHandler(outputChannel)).provideCodeActions(
            { uri: vscode.Uri.file("/Project/Content/device.verse"), eol: vscode.EndOfLine.LF, getText: () => text } as unknown as vscode.TextDocument,
            range,
            { diagnostics: [{ message, range }] } as unknown as vscode.CodeActionContext,
            {} as unknown as vscode.CancellationToken,
        );
        return actions ?? [];
    };

    it("moves the import that the file already has", async () => {
        const [action, ...others] = await actionsFor("using { Random }\nusing { /Verse.org }\n\ncode()\n");

        expect(others).toEqual([]);
        expect(action.title).toBe("Move import up: using { /Verse.org }");
        expect(action.edit).toBeUndefined();
        expect(action.command?.command).toBe("verseAutoImports.moveImportUp");
        expect(action.command?.arguments?.slice(1)).toEqual(["using { /Verse.org }", { line: 0, character: 8 }]);
    });

    it("adds the import when the file does not have it", async () => {
        const [action] = await actionsFor("using { Random }\n\ncode()\n");

        expect(action.title).toBe("Add import: using { /Verse.org }");
        expect(action.command?.command).toBe("verseAutoImports.addSingleImport");
    });
});
