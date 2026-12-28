import * as vscode from "vscode";
import type { ProjectPathHandler } from "../../project";
import { ConversionReport, ImportPathConverter } from "../ImportPathConverter";

const PROJECT = "/mygame@fortnite.com/mygame";

/** A converter for a file of the project at `projectVersePath`. */
function converterFor(projectVersePath: string | null): ImportPathConverter {
    return new ImportPathConverter({
        getProjectVersePath: async () => projectVersePath,
        getRootPluginName: async () => null,
    } as unknown as ProjectPathHandler);
}

interface RecordedOperation {
    kind: "insert" | "delete" | "replace";
    range?: { start: { line: number; character: number }; end: { line: number; character: number } };
    text?: string;
}

function fakeDocument(lines: string[], eol: "\n" | "\r\n" = "\n"): vscode.TextDocument {
    const text = lines.join(eol);
    return {
        uri: vscode.Uri.file("C:/project/test.verse"),
        getText: () => text,
    } as unknown as vscode.TextDocument;
}

const applyEditMock = () => vscode.workspace.applyEdit as unknown as jest.Mock;

const replacedOperation = (): RecordedOperation => {
    const edit = applyEditMock().mock.calls[0][0] as { operations: RecordedOperation[] };
    return edit.operations[0];
};

describe("ImportPathConverter.applyConversion", () => {
    let converter: ImportPathConverter;

    /** A resolved relative-to-absolute conversion of `using { Gadgets.Tools }`. */
    const conversion = (line?: number) => ({
        originalImport: "using { Gadgets.Tools }",
        convertedImport: "using { /mygame@fortnite.com/mygame/Gadgets/Tools }",
        moduleName: "Tools",
        isAmbiguous: false,
        line,
    });

    beforeEach(() => {
        converter = converterFor(PROJECT);
        applyEditMock().mockClear();
    });

    it("edits the line the conversion names, not an identical statement commented out above it", async () => {
        // The commented copy carries no CodeLens after the scanner change, but a
        // search from the top of the document still reaches it first.
        const document = fakeDocument(["<#", "using { Gadgets.Tools }", "#>", "", "using { Gadgets.Tools }", "", "code()"]);

        expect(await converter.applyConversion(document, conversion(4))).toBe(true);

        const replaced = replacedOperation();
        expect(replaced.kind).toBe("replace");
        expect(replaced.range!.start.line).toBe(4);
        expect(replaced.range!.end.line).toBe(4);
        expect(replaced.text).toBe("using { /mygame@fortnite.com/mygame/Gadgets/Tools }");
    });

    it("edits the named one of two identical imports rather than the first", async () => {
        const document = fakeDocument(["using { Gadgets.Tools }", "using { Gadgets.Tools }", "", "code()"]);

        expect(await converter.applyConversion(document, conversion(1))).toBe(true);

        expect(replacedOperation().range!.start.line).toBe(1);
    });

    it("keeps the indentation of the line it edits", async () => {
        // The named line wins on trimmed text, so it survives the user indenting
        // the import while the conversion resolves - and the rewrite has to keep
        // that indent rather than flatten the line.
        const document = fakeDocument(["    using { Gadgets.Tools }", "", "code()"]);

        expect(await converter.applyConversion(document, conversion(0))).toBe(true);

        expect(replacedOperation().text).toBe("    using { /mygame@fortnite.com/mygame/Gadgets/Tools }");
    });

    it("falls back to the first convertible import when the conversion names no line", async () => {
        const document = fakeDocument(["", "using { Gadgets.Tools }", "", "code()"]);

        expect(await converter.applyConversion(document, conversion())).toBe(true);

        expect(replacedOperation().range!.start.line).toBe(1);
    });

    it("does not take another import with the same text for the named line", async () => {
        const document = fakeDocument(["using { Gadgets.Tools }", "", "code()"]);

        expect(await converter.applyConversion(document, conversion(7))).toBe(false);
        expect(applyEditMock()).not.toHaveBeenCalled();
    });

    it("reports failure when the statement is nowhere in the document", async () => {
        const document = fakeDocument(["using { Other.Module }", "", "code()"]);

        expect(await converter.applyConversion(document, conversion(0))).toBe(false);
        expect(applyEditMock()).not.toHaveBeenCalled();
    });

    it("keeps the comment trailing the line it converts", async () => {
        // The replacement is built from the statement alone, so the annotation
        // the author wrote beside the import has to be put back onto it.
        const document = fakeDocument(["using { Gadgets.Tools } # only the tools, not the gadgets", "", "code()"]);
        const annotated = { ...conversion(0), originalImport: "using { Gadgets.Tools } # only the tools, not the gadgets" };

        expect(await converter.applyConversion(document, annotated)).toBe(true);

        expect(replacedOperation().text).toBe("using { /mygame@fortnite.com/mygame/Gadgets/Tools } # only the tools, not the gadgets");
    });

    it("keeps an inline block comment trailing the line it converts", async () => {
        // `<# ... #>` closes on the same line, so it annotates that line only.
        // An opener the line never closes anchors the lines below it instead,
        // and scanConvertibleImports keeps that one away from the converter.
        const document = fakeDocument(["using { Gadgets.Tools } <# tools only #>", "", "code()"]);
        const annotated = { ...conversion(0), originalImport: "using { Gadgets.Tools } <# tools only #>" };

        expect(await converter.applyConversion(document, annotated)).toBe(true);

        expect(replacedOperation().text).toBe("using { /mygame@fortnite.com/mygame/Gadgets/Tools } <# tools only #>");
    });

    it("keeps indentation and a trailing comment together", async () => {
        const document = fakeDocument(["    using { Gadgets.Tools } # kept", "", "code()"]);
        const annotated = { ...conversion(0), originalImport: "using { Gadgets.Tools } # kept" };

        expect(await converter.applyConversion(document, annotated)).toBe(true);

        expect(replacedOperation().text).toBe("    using { /mygame@fortnite.com/mygame/Gadgets/Tools } # kept");
    });

    it("keeps the dotted style when the trailing comment of an ambiguous import contains a brace", async () => {
        // The user picks the path from a quick pick, and the style comes from
        // the statement the pick was offered against. A `{` in the comment is
        // prose, not syntax, so it must not turn a dotted import braced.
        const line = "using. Gadgets.Tools # prefer {Tools} over {Gadgets}";
        const document = fakeDocument([line, "", "code()"]);
        const ambiguous = {
            originalImport: line,
            convertedImport: "",
            moduleName: "Tools",
            isAmbiguous: true,
            possiblePaths: ["/mygame@fortnite.com/mygame/Gadgets/Tools", "/mygame@fortnite.com/mygame/UI/Gadgets/Tools"],
            line: 0,
        };

        expect(await converter.applyConversion(document, ambiguous, "/mygame@fortnite.com/mygame/Gadgets/Tools")).toBe(true);

        expect(replacedOperation().text).toBe("using. /mygame@fortnite.com/mygame/Gadgets/Tools # prefer {Tools} over {Gadgets}");
    });

    it("writes nothing for an ambiguous import with no picked path", async () => {
        const document = fakeDocument(["using { Gadgets.Tools }", "", "code()"]);
        const ambiguous = { ...conversion(0), convertedImport: "", isAmbiguous: true, possiblePaths: ["/mygame@fortnite.com/mygame/Gadgets/Tools"] };

        expect(await converter.applyConversion(document, ambiguous)).toBe(false);
        expect(applyEditMock()).not.toHaveBeenCalled();
    });

    it("does not carry the carriage return of a CRLF line into the comment it restores", async () => {
        // The comment is read back out of the line about to be replaced, so a
        // `\r` left on that line would be written into the middle of the
        // rebuilt one - splitting it where the comment starts.
        const document = fakeDocument(["using { Gadgets.Tools } # kept", "", "code()"], "\r\n");
        const annotated = { ...conversion(0), originalImport: "using { Gadgets.Tools } # kept" };

        expect(await converter.applyConversion(document, annotated)).toBe(true);

        expect(replacedOperation().text).toBe("using { /mygame@fortnite.com/mygame/Gadgets/Tools } # kept");
    });

    it("ends the replace range at the true end of a CRLF line", async () => {
        // The end column comes from the split line's length, so splitting on
        // "\n" makes it one past the end of the line on every CRLF document.
        // Real VS Code clamps the overshoot, which is exactly why nothing here
        // can be left resting on it.
        const document = fakeDocument(["using { Gadgets.Tools }", "", "code()"], "\r\n");

        expect(await converter.applyConversion(document, conversion(0))).toBe(true);

        const range = replacedOperation().range!;
        expect(range.start).toEqual({ line: 0, character: 0 });
        expect(range.end).toEqual({ line: 0, character: "using { Gadgets.Tools }".length });
    });

    it("leaves every other line of a CRLF document byte-identical", async () => {
        const lines = ["using { Gadgets.Tools }", "", "code()"];
        const document = fakeDocument(lines, "\r\n");

        expect(await converter.applyConversion(document, conversion(0))).toBe(true);

        const replaced = replacedOperation();
        expect(applyOperation(document.getText(), replaced, "\r\n")).toBe(["using { /mygame@fortnite.com/mygame/Gadgets/Tools }", "", "code()"].join("\r\n"));
    });
});

/**
 * Applies a recorded replace operation to `text`, resolving its positions the
 * way VS Code does: against lines that exclude the terminator.
 *
 * The mock's Range does not clamp an out-of-range column, which is what lets a
 * test see the range the code actually built rather than the one the host
 * would have salvaged from it.
 */
function applyOperation(text: string, operation: RecordedOperation, eol: "\n" | "\r\n"): string {
    const lines = text.split(eol);
    const offsetOf = (position: { line: number; character: number }) => lines.slice(0, position.line).reduce((total, line) => total + line.length + eol.length, 0) + position.character;

    return text.slice(0, offsetOf(operation.range!.start)) + operation.text + text.slice(offsetOf(operation.range!.end));
}

describe("ImportPathConverter import classification", () => {
    it("judges a dotted import on its own path, not on a `using { X }` in its comment", () => {
        const converter = converterFor(PROJECT);
        const statement = "using. Economy.Shop # was using { /Verse.org/Simulation }";

        expect(converter.isFullPathImport(statement)).toBe(false);
        expect(converter.isBuiltinModule(statement)).toBe(false);
        expect(converter.extractModuleName(statement)).toBe("Economy.Shop");
    });

    // scanConvertibleImports keeps such lines away from the converter. The path
    // readers must stay right without that filter.
    it("reads a dotted path as far as the statement ends, not to end of line", () => {
        const converter = converterFor(PROJECT);

        expect(converter.extractModuleName("using. Gadgets.Tools; MyVal := 5")).toBe("Gadgets.Tools");
    });

    it("names the module of a dotted absolute path without the statement written after it", () => {
        const converter = converterFor(PROJECT);

        expect(converter.extractModuleName("using. /mygame@fortnite.com/mygame/Gadgets/Tools; MyVal := 5")).toBe("Tools");
    });
});

/** What the compiler says about the relative path of one `using`. */
interface Meaning {
    path?: string;
    errors?: { code: string; message: string; character?: number }[];
}

/** An ambiguous name, in the compiler's words. */
const ambiguity = (name: string, ...paths: string[]) => ({
    code: "3588",
    message: `Identifier ${name} is ambiguous; could be one of:\n${paths.map((path) => `    ${path.replace(/^(.*)\/([^/]+)$/, "($1:)$2")}`).join("\n")}`,
});

/**
 * A document in a project, with a language server that answers for the text as
 * it was `COMPILE_MS` earlier, as Epic's does.
 */
class LiveDocument {
    static readonly COMPILE_MS = 700;
    static readonly FILE = "C:/Project/Content/Systems/Economy/Feature.verse";

    private compiled: string[];
    private exception?: { path: string; meaning: Meaning; applies: (compiled: string[]) => boolean };
    private readonly changeListeners = new Set<(event: vscode.TextDocumentChangeEvent) => void>();
    readonly document: vscode.TextDocument;

    constructor(
        public lines: string[],
        private readonly meanings: Record<string, Meaning>,
        fsPath = LiveDocument.FILE,
    ) {
        this.compiled = [...lines];
        this.document = { uri: vscode.Uri.file(fsPath), getText: () => this.lines.join("\n") } as unknown as vscode.TextDocument;

        (vscode.workspace.onDidChangeTextDocument as jest.Mock).mockImplementation((listener: (event: vscode.TextDocumentChangeEvent) => void) => {
            this.changeListeners.add(listener);
            return { dispose: () => this.changeListeners.delete(listener) };
        });
        applyEditMock()
            .mockReset()
            .mockImplementation(async (edit: { operations: RecordedOperation[] }) => {
                for (const { range, text } of edit.operations) this.lines[range!.start.line] = text!;
                this.announce(edit.operations.map(({ range, text }) => ({ range, text })));
                this.compileLater();
                return true;
            });
        (vscode.commands.executeCommand as jest.Mock).mockImplementation(async (_command: string, _uri: unknown, { line, character }: vscode.Position) => {
            // Beyond the end of the text that it compiled, the server has no answer.
            const path = character < (this.compiled[line] ?? "").length ? this.meaningOf(line)?.path : undefined;
            return path ? [{ contents: [{ value: `\`\`\`verse\n${path.replace(/^(.*)\/([^/]+)$/, "($1:)$2")}\n\`\`\`` }] }] : [];
        });
        (vscode.languages.getDiagnostics as jest.Mock).mockImplementation(() =>
            this.compiled.flatMap((_, line) =>
                (this.meaningOf(line)?.errors ?? []).map(({ code, message, character = 0 }) => ({ code, message, severity: vscode.DiagnosticSeverity.Error, range: { start: { line, character } } })),
            ),
        );
    }

    /** Puts another text in the editor that the server has not compiled yet. */
    typeUncompiled(lines: string[]): void {
        this.lines = lines;
        this.compileLater();
    }

    /** Types whole lines above `line`. */
    insertLines(line: number, ...inserted: string[]): void {
        this.lines.splice(line, 0, ...inserted);
        const at = new vscode.Position(line, 0);
        this.announce([{ range: new vscode.Range(at, at), text: inserted.map((text) => `${text}\n`).join("") }]);
        this.compileLater();
    }

    private announce(contentChanges: unknown[]): void {
        this.changeListeners.forEach((listener) => listener({ document: this.document, contentChanges } as unknown as vscode.TextDocumentChangeEvent));
    }

    private compileLater(): void {
        const written = [...this.lines];
        setTimeout(() => (this.compiled = written), LiveDocument.COMPILE_MS);
    }

    /** Makes the server read one line of the text before the others. */
    compileOnly(line: number): void {
        this.compiled = this.lines.map((text, i) => (i === line ? text : ""));
    }

    /** Gives one path another meaning in each compiled text that `applies` accepts. */
    changeMeaningWhile(path: string, meaning: Meaning, applies: (compiled: string[]) => boolean): void {
        this.exception = { path, meaning, applies };
    }

    private meaningOf(line: number): Meaning | undefined {
        const path = /using(?: \{ |\. )([^ }]+)/.exec(this.compiled[line] ?? "")?.[1];
        if (path !== undefined && path === this.exception?.path && this.exception.applies(this.compiled)) return this.exception.meaning;
        return path === undefined ? undefined : this.meanings[path];
    }
}

describe("ImportPathConverter with the compiler's answers", () => {
    beforeEach(() => {
        jest.useFakeTimers();
        (vscode.workspace as unknown as { workspaceFolders: unknown }).workspaceFolders = [{ uri: { fsPath: "C:/Project" }, name: "Project", index: 0 }];
    });

    afterEach(() => {
        jest.useRealTimers();
        (vscode.workspace as unknown as { workspaceFolders: unknown }).workspaceFolders = undefined;
        applyEditMock().mockReset().mockResolvedValue(true);
        (vscode.workspace.onDidChangeTextDocument as jest.Mock).mockReset().mockReturnValue({ dispose: jest.fn() });
        (vscode.commands.executeCommand as jest.Mock).mockReset().mockResolvedValue(undefined);
        (vscode.languages.getDiagnostics as jest.Mock).mockReset().mockReturnValue([]);
    });

    /** Runs a conversion to its end, with the time that its waits need. */
    async function settle(conversion: Promise<ConversionReport>): Promise<ConversionReport> {
        await jest.advanceTimersByTimeAsync(60_000);
        return conversion;
    }

    const startAbsolute = (converter: ImportPathConverter, { document }: LiveDocument) => converter.inTurn(document, () => converter.convertToFullPath(document));
    const startRelative = (converter: ImportPathConverter, { document }: LiveDocument, imports?: { statement: string; line: number }[]) =>
        converter.inTurn(document, () => converter.convertToRelativePath(document, imports));
    const toAbsolute = (live: LiveDocument) => settle(startAbsolute(converterFor(PROJECT), live));
    const toRelative = (live: LiveDocument, projectVersePath: string | null = PROJECT) => settle(startRelative(converterFor(projectVersePath), live));

    /** Whether the check of a document is over, read with `isOver()`. */
    const watchCheck = (converter: ImportPathConverter, live: LiveDocument) => {
        let over = false;
        void converter.whenChecked(live.document.uri).then(() => (over = true));
        return { isOver: () => over };
    };

    describe("convertToFullPath", () => {
        it("takes the module that the compiler resolved, not a namesake", async () => {
            const live = new LiveDocument(["using { /Verse.org }", "using { SpatialMath }"], { SpatialMath: { path: "/Verse.org/SpatialMath" } });

            const report = await toAbsolute(live);

            expect(report).toMatchObject({ unchanged: 1, declined: [], conversions: [{ convertedImport: "using { /Verse.org/SpatialMath }", isAmbiguous: false, line: 1 }] });
            expect(applyEditMock()).not.toHaveBeenCalled();
        });

        it("keeps the dotted style when the comment holds a brace", async () => {
            const live = new LiveDocument(["using. Shop # was { Store }"], { Shop: { path: `${PROJECT}/Shop` } });

            expect((await toAbsolute(live)).conversions[0].convertedImport).toBe(`using. ${PROJECT}/Shop`);
        });

        it("offers each meaning of an ambiguous segment, with the segments after it", async () => {
            const live = new LiveDocument(["using { UI.Shop }"], { "UI.Shop": { errors: [ambiguity("UI", `${PROJECT}/UI`, `${PROJECT}/Systems/UI`)] } });

            expect((await toAbsolute(live)).conversions).toMatchObject([{ convertedImport: "", isAmbiguous: true, possiblePaths: [`${PROJECT}/UI/Shop`, `${PROJECT}/Systems/UI/Shop`] }]);
        });

        it("drops the meaning that the compiler says is not a module", async () => {
            const live = new LiveDocument(["using { Shop }"], {
                Shop: { path: `${PROJECT}/Shop`, errors: [ambiguity("Shop", `${PROJECT}/Shop`, `${PROJECT}/Systems/Shop`), { code: "3614", message: "Not a module" }] },
            });

            expect((await toAbsolute(live)).conversions).toMatchObject([{ convertedImport: `using { ${PROJECT}/Systems/Shop }`, isAmbiguous: false }]);
        });

        it("still asks when only one of two meanings can be written", async () => {
            const live = new LiveDocument(["using { Shop }"], { Shop: { errors: [ambiguity("Shop", `${PROJECT}/2Player/Shop`, `${PROJECT}/Systems/Shop`)] } });

            expect((await toAbsolute(live)).conversions).toMatchObject([{ isAmbiguous: true, possiblePaths: [`${PROJECT}/Systems/Shop`] }]);
        });

        it("names the segment that no `using` can write", async () => {
            const live = new LiveDocument(["using { Shop }"], { Shop: { path: `${PROJECT}/2Player/Shop` } });

            expect(await toAbsolute(live)).toMatchObject({ conversions: [], declined: [{ originalImport: "using { Shop }", reason: "'2Player' cannot appear in a Verse path." }] });
        });

        it("gives the compiler's own words for a name that is not a module", async () => {
            const live = new LiveDocument(["using { shop_device }"], { shop_device: { path: `${PROJECT}/shop_device`, errors: [{ code: "3614", message: "`shop_device` is not a module\nmore" }] } });

            expect((await toAbsolute(live)).declined).toEqual([{ originalImport: "using { shop_device }", reason: "Verse compiler: `shop_device` is not a module" }]);
        });

        it("converts a module that is only not visible from here", async () => {
            const live = new LiveDocument(["using { Shop }"], { Shop: { path: `${PROJECT}/Shop`, errors: [{ code: "3593", message: "Not accessible" }] } });

            expect((await toAbsolute(live)).conversions).toHaveLength(1);
        });

        it("says so when the server gives no answer", async () => {
            const live = new LiveDocument(["using { Shop }"], {});

            expect((await toAbsolute(live)).declined[0].reason).toMatch(/^The Verse language server gave no answer/);
        });

        it("does not take the answer for the text before the last edit", async () => {
            const live = new LiveDocument(["using { Bank }"], { Bank: { path: `${PROJECT}/Bank` }, Shop: { path: `${PROJECT}/Shop` } });
            live.typeUncompiled(["using { Shop }"]);

            expect((await toAbsolute(live)).conversions).toMatchObject([{ convertedImport: `using { ${PROJECT}/Shop }` }]);
        });

        it("does not take an old answer with the same last name", async () => {
            const live = new LiveDocument(["using { A.Shop }"], { "A.Shop": { path: `${PROJECT}/A/Shop` }, "B.Shop": { path: `${PROJECT}/B/Shop` } });
            live.typeUncompiled(["using { B.Shop }"]);

            expect((await toAbsolute(live)).conversions).toMatchObject([{ convertedImport: `using { ${PROJECT}/B/Shop }` }]);
        });

        it("waits for a server that is still starting", async () => {
            const live = new LiveDocument([], { Shop: { path: `${PROJECT}/Shop` } });
            live.lines = ["using { Shop }"];
            setTimeout(() => live.typeUncompiled(live.lines), 8_000);

            expect((await toAbsolute(live)).conversions).toHaveLength(1);
        });

        it("offers the meanings of the segment that the error stands on, when another one has the same name", async () => {
            const meanings = [`${PROJECT}/Shop/Shop`, `${PROJECT}/Systems/Shop/Shop`];
            const live = new LiveDocument(["using { Shop.Shop }"], { "Shop.Shop": { errors: [{ ...ambiguity("Shop", ...meanings), character: "using { Shop.".length }] } });

            expect((await toAbsolute(live)).conversions).toMatchObject([{ isAmbiguous: true, possiblePaths: meanings }]);
        });

        it("keeps on waiting when the first errors come after a slow start", async () => {
            const live = new LiveDocument([], { Shop: { path: `${PROJECT}/Shop` }, Gone: { errors: [{ code: "3506", message: "Unknown" }] } });
            live.lines = ["using { Shop }", "using { Gone }"];
            // The errors of another file part come one second before the answer.
            setTimeout(() => live.compileOnly(1), 10_000);
            setTimeout(() => live.typeUncompiled(live.lines), 10_300);

            expect((await toAbsolute(live)).conversions).toHaveLength(1);
        });

        it("says that the document changed when the import is gone", async () => {
            const live = new LiveDocument(["using { Shop }"], {});
            const conversion = startAbsolute(converterFor(PROJECT), live);
            await jest.advanceTimersByTimeAsync(300);
            live.lines = [""];

            expect((await settle(conversion)).declined[0].reason).toMatch(/^The document may have changed/);
        });

        it("starts a conversion only after the edits of the one before it", async () => {
            const live = new LiveDocument(["using { Shop }"], { Shop: { path: `${PROJECT}/Shop` } });
            const converter = converterFor(PROJECT);
            const first = converter.inTurn(live.document, async () => {
                const report = await converter.convertToFullPath(live.document);
                await converter.applyConversion(live.document, report.conversions[0]);
                return report;
            });
            const second = startAbsolute(converter, live);

            expect([await settle(first), await settle(second)]).toMatchObject([{ declined: [] }, { conversions: [], declined: [], unchanged: 1 }]);
        });

        it("asks the user to confirm a module of another name", async () => {
            const live = new LiveDocument(["using { Gfx }"], { Gfx: { path: `${PROJECT}/Graphics` } });

            expect((await toAbsolute(live)).conversions).toMatchObject([{ convertedImport: "", isAmbiguous: true, possiblePaths: [`${PROJECT}/Graphics`] }]);
        });
    });

    describe("convertToRelativePath", () => {
        const absolute = (path: string) => `using { ${PROJECT}/${path} }`;

        it("writes the shortest reference that the compiler confirms", async () => {
            const live = new LiveDocument([`${absolute("Systems/Economy/Shop")} # stock`], { Shop: { path: `${PROJECT}/Systems/Economy/Shop` } });

            const report = await toRelative(live);

            expect(report).toMatchObject({ unchanged: 0, declined: [], conversions: [{ convertedImport: "using { Shop }" }] });
            expect(live.lines).toEqual(["using { Shop } # stock"]);
        });

        it("puts the absolute path back when the name is ambiguous", async () => {
            const original = absolute("UI/player_ui");
            const other = "/UnrealEngine.com/Temporary/UI";
            const live = new LiveDocument([original], { "UI.player_ui": { path: `${PROJECT}/UI/player_ui`, errors: [ambiguity("UI", `${PROJECT}/UI`, other)] } });

            const report = await toRelative(live);

            expect(live.lines).toEqual([original]);
            expect(report).toMatchObject({ conversions: [], declined: [{ originalImport: original, reason: `'UI' is ambiguous here. It could also mean ${other}.` }] });
        });

        it("puts the absolute path back when the name means another module", async () => {
            const original = absolute("Shop");
            const live = new LiveDocument([original], { Shop: { path: `${PROJECT}/Systems/Shop` } });

            expect((await toRelative(live)).declined[0].reason).toBe(`'Shop' means ${PROJECT}/Systems/Shop here.`);
            expect(live.lines).toEqual([original]);
        });

        it("keeps the right imports beside a wrong one", async () => {
            const wrong = absolute("Shop");
            const live = new LiveDocument([absolute("Bank"), wrong, absolute("Vault")], {
                Bank: { path: `${PROJECT}/Bank` },
                Shop: { path: `${PROJECT}/Systems/Shop` },
                Vault: { path: `${PROJECT}/Vault` },
            });

            const report = await toRelative(live);

            expect(live.lines).toEqual(["using { Bank }", wrong, "using { Vault }"]);
            expect(report.conversions).toHaveLength(2);
            expect(report.declined).toHaveLength(1);
        });

        it("reads the other imports again after it put one back", async () => {
            const [wrong, right] = [absolute("Shop"), absolute("Bank")];
            const live = new LiveDocument([wrong, right], { Shop: { path: `${PROJECT}/Systems/Shop` }, Bank: { path: `${PROJECT}/Bank` } });
            // Bank means another module for as long as the wrong import is there.
            const bank = { path: `${PROJECT}/Systems/Bank` };
            live.changeMeaningWhile("Bank", bank, (compiled) => compiled[0] === "using { Shop }");

            const report = await toRelative(live);

            expect(live.lines).toEqual([wrong, "using { Bank }"]);
            expect(report.declined).toHaveLength(1);
        });

        it("puts back the import that moved, not the user's own one with the same text", async () => {
            const live = new LiveDocument(["using { Shop }", "using { Bank }", absolute("Shop")], { Shop: { path: `${PROJECT}/Systems/Shop` }, Bank: { path: `${PROJECT}/Bank` } });
            const conversion = startRelative(converterFor(PROJECT), live);
            await jest.advanceTimersByTimeAsync(300);
            live.insertLines(1, "# mine", "using { Shop }");

            const report = await settle(conversion);

            expect(live.lines).toEqual(["using { Shop }", "# mine", "using { Shop }", "using { Bank }", absolute("Shop")]);
            expect(report.declined).toHaveLength(1);
        });

        it("says that it checks a document until the compiler confirmed it", async () => {
            const live = new LiveDocument([absolute("Shop")], { Shop: { path: `${PROJECT}/Shop` } });
            const converter = converterFor(PROJECT);

            const conversion = startRelative(converter, live);
            await jest.advanceTimersByTimeAsync(300);
            const check = watchCheck(converter, live);
            await jest.advanceTimersByTimeAsync(100);
            expect(check.isOver()).toBe(false);

            await settle(conversion);
            expect(check.isOver()).toBe(true);
        });

        it("puts back only the import that gets no answer", async () => {
            const unanswered = absolute("Shop");
            const live = new LiveDocument([absolute("Bank"), unanswered], { Bank: { path: `${PROJECT}/Bank` } });

            const report = await toRelative(live);

            expect(live.lines).toEqual(["using { Bank }", unanswered]);
            expect(report.conversions).toHaveLength(1);
            expect(report.declined).toEqual([{ originalImport: unanswered, reason: expect.stringMatching(/gave no answer/) }]);
        });

        it("still checks until the server has read the import that was put back", async () => {
            const live = new LiveDocument([absolute("Shop")], { Shop: { path: `${PROJECT}/Systems/Shop` } });
            const converter = converterFor(PROJECT);
            const conversion = startRelative(converter, live);

            while (live.lines[0] === absolute("Shop")) await jest.advanceTimersByTimeAsync(50);
            while (live.lines[0] !== absolute("Shop")) await jest.advanceTimersByTimeAsync(50);
            const check = watchCheck(converter, live);
            await jest.advanceTimersByTimeAsync(LiveDocument.COMPILE_MS - 100);
            expect(check.isOver()).toBe(false);

            await settle(conversion);
            expect(check.isOver()).toBe(true);
        });

        it("runs two conversions of one document one after the other", async () => {
            const live = new LiveDocument([absolute("Shop"), absolute("Bank")], { Shop: { path: `${PROJECT}/Shop` }, Bank: { path: `${PROJECT}/Bank` } });
            const converter = converterFor(PROJECT);
            const [shop, bank] = live.lines.map((statement, line) => startRelative(converter, live, [{ statement, line }]));

            await jest.advanceTimersByTimeAsync(300);
            expect(live.lines).toEqual(["using { Shop }", absolute("Bank")]);

            expect([await settle(shop), await settle(bank)]).toMatchObject([{ declined: [] }, { declined: [] }]);
            expect(live.lines).toEqual(["using { Shop }", "using { Bank }"]);
        });

        it("says so when the document changed and the absolute path cannot go back", async () => {
            const live = new LiveDocument([absolute("Shop")], { Shop: { path: `${PROJECT}/Systems/Shop` } });
            const applied = applyEditMock().getMockImplementation()!;
            applyEditMock().mockImplementationOnce(applied).mockResolvedValueOnce(false);

            expect((await toRelative(live)).declined[0].reason).toMatch(/could not be put back, because the document changed\.$/);
        });

        it("leaves an import that already has an error", async () => {
            const original = absolute("Gone");
            const live = new LiveDocument([original], { [`${PROJECT}/Gone`]: { errors: [{ code: "3506", message: "Unknown identifier `Gone`" }] } });

            expect((await toRelative(live)).declined).toEqual([{ originalImport: original, reason: "Verse compiler: Unknown identifier `Gone`" }]);
            expect(applyEditMock()).not.toHaveBeenCalled();
        });

        it("counts Epic's modules as nothing, and declines another project's", async () => {
            const live = new LiveDocument(["using { /Verse.org/Simulation }", "using { Bank }", "using { /other@fortnite.com/other/Shop }"], {});

            const report = await toRelative(live);

            expect(report).toMatchObject({ conversions: [], unchanged: 1, declined: [{ reason: "Only modules inside this project have a relative path." }] });
        });

        it("declines without a project file", async () => {
            const live = new LiveDocument([absolute("Shop")], {});

            expect((await toRelative(live, null)).declined[0].reason).toBe("No .uefnproject file was found for this file.");
        });

        it("declines in a file outside Content", async () => {
            const live = new LiveDocument([absolute("Shop")], {}, "C:/Project/Feature.verse");

            expect((await toRelative(live)).declined[0].reason).toBe("This file is not in the project's Content folder.");
        });
    });
});
