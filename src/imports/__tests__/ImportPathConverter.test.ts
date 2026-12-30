import * as vscode from "vscode";
import type { ProjectPathHandler } from "../../project";
import { ConversionReport, ImportPathConverter } from "../ImportPathConverter";
import { clearFiles, serveFiles, showDocuments, unsavedDocument, uriOf } from "./projectFiles";

const PROJECT = "/mygame@fortnite.com/mygame";

/** A converter for a file of the project at `projectVersePath`. */
function converterFor(projectVersePath: string | null): ImportPathConverter {
    return new ImportPathConverter({
        getProjectVersePath: async () => projectVersePath,
        getProjectFileDirectory: async () => (projectVersePath === null ? null : "C:/Project"),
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
        // The commented copy is no import for the scanner, but a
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

        expect(converter.isAbsolutePathImport(statement)).toBe(false);
        expect(converter.isBuiltinModule(statement)).toBe(false);
    });
});

/** What the compiler says about the relative path of one `using`. */
interface Meaning {
    path?: string;
    errors?: { code: string; message: string; character?: number }[];
}

/** What the server lists, and what the disk has. */
interface Definitions {
    /** The scopes that define a name. */
    owners?: Record<string, string[]>;
    /** Folders of the project that hold Verse files. The ones that the server's answers name when left out. */
    folders?: string[];
    /** Other files of the project. */
    files?: Record<string, string>;
    /** Whether the server has read Epic's digests. */
    isReady?: boolean;
    /** Resolves when the server answers a lookup. */
    answer?: () => Promise<unknown>;
}

/** The file whose warnings the server publishes after each compile. */
const MARKER = vscode.Uri.file("C:/Digests/Verse/Verse.digest.verse");

/** An ambiguous name, in the compiler's words. */
const ambiguity = (name: string, ...paths: string[]) => ({
    code: "3588",
    message: `Identifier ${name} is ambiguous; could be one of:\n${paths.map((path) => `    ${path.replace(/^(.*)\/([^/]+)$/, "($1:)$2")}`).join("\n")}`,
});

/** The folders of the project's modules in the server's answers. */
const foldersIn = (meanings: Record<string, Meaning>) => Object.values(meanings).flatMap(({ path }) => (path?.startsWith(`${PROJECT}/`) ? [path.slice(PROJECT.length + 1)] : []));

/**
 * A document in a project, with a language server that answers for the text as
 * it was `COMPILE_MS` earlier, as Epic's does.
 */
class LiveDocument {
    static readonly COMPILE_MS = 700;
    static readonly FILE = "C:/Project/Content/Systems/Economy/Feature.verse";

    private compiled: string[];
    /** Whether the server publishes the diagnostics of a compile, as it does unless it is slower than the test. */
    publishes = true;
    private readonly resultListeners = new Set<(event: vscode.DiagnosticChangeEvent) => void>();
    private readonly changeListeners = new Set<(event: vscode.TextDocumentChangeEvent) => void>();
    readonly document: vscode.TextDocument;
    /** The disk. */
    readonly files: Record<string, string>;

    constructor(
        public lines: string[],
        private readonly meanings: Record<string, Meaning>,
        { owners = {}, folders = foldersIn(meanings), files = {}, isReady = true, answer = async () => undefined }: Definitions = {},
        fsPath = LiveDocument.FILE,
    ) {
        this.compiled = [...lines];
        this.document = { uri: vscode.Uri.file(fsPath), version: 1, isClosed: false, isDirty: true, getText: () => this.lines.join("\n") } as unknown as vscode.TextDocument;

        (vscode.workspace.onDidChangeTextDocument as jest.Mock).mockImplementation((listener: (event: vscode.TextDocumentChangeEvent) => void) => {
            this.changeListeners.add(listener);
            return { dispose: () => this.changeListeners.delete(listener) };
        });
        (vscode.languages.onDidChangeDiagnostics as jest.Mock).mockImplementation((listener: (event: vscode.DiagnosticChangeEvent) => void) => {
            this.resultListeners.add(listener);
            return { dispose: () => this.resultListeners.delete(listener) };
        });
        applyEditMock()
            .mockReset()
            .mockImplementation(async (edit: { operations: RecordedOperation[] }) => {
                for (const { range, text } of edit.operations) this.lines[range!.start.line] = text!;
                this.announce(edit.operations.map(({ range, text }) => ({ range, text })));
                this.compileLater();
                return true;
            });
        this.files = { ...Object.fromEntries(folders.map((folder) => [`${folder}/module.verse`, ""])), ...files };
        serveFiles(this.files);
        showDocuments(this.document);
        (vscode.commands.executeCommand as jest.Mock).mockImplementation(async (command: string, subject: unknown, position?: vscode.Position) => {
            if (command === "vscode.executeWorkspaceSymbolProvider") {
                await answer();
                const scopes = { ...(isReady && { vector3: ["/Verse.org/SpatialMath"] }), ...owners }[subject as string] ?? [];
                return scopes.map((scope) => ({ name: `(${scope}:)${subject}` }));
            }
            const { line, character } = position!;
            // Beyond the end of the text that it compiled, the server has no answer.
            const path = character < (this.compiled[line] ?? "").length ? this.meaningOf(line)?.path : undefined;
            return path ? [{ contents: [{ value: `\`\`\`verse\n${path.replace(/^(.*)\/([^/]+)$/, "($1:)$2")}\n\`\`\`` }] }] : [];
        });
        (vscode.languages.getDiagnostics as jest.Mock).mockImplementation((uri: vscode.Uri) =>
            uri === MARKER
                ? [{}]
                : this.compiled.flatMap((_, line) =>
                      (this.meaningOf(line)?.errors ?? []).map(({ code, message, character = 0 }) => ({
                          code,
                          message,
                          severity: vscode.DiagnosticSeverity.Error,
                          range: { start: { line, character } },
                      })),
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

    /** Gives a name another meaning for the server. */
    mean(name: string, path: string): void {
        this.meanings[name] = { path };
    }

    close(): void {
        Object.assign(this.document, { isClosed: true });
    }

    private announce(contentChanges: unknown[]): void {
        Object.assign(this.document, { version: this.document.version + 1 });
        this.changeListeners.forEach((listener) => listener({ document: this.document, contentChanges } as unknown as vscode.TextDocumentChangeEvent));
    }

    private compileLater(): void {
        const written = [...this.lines];
        setTimeout(() => {
            this.compiled = written;
            if (this.publishes) this.resultListeners.forEach((listener) => listener({ uris: [MARKER] }));
        }, LiveDocument.COMPILE_MS);
    }

    /** Makes the server read one line of the text before the others. */
    compileOnly(line: number): void {
        this.compiled = this.lines.map((text, i) => (i === line ? text : ""));
    }

    private meaningOf(line: number): Meaning | undefined {
        const path = /using(?: \{ |\. )([^ }]+)/.exec(this.compiled[line] ?? "")?.[1];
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
        (vscode.languages.onDidChangeDiagnostics as jest.Mock).mockReset().mockReturnValue({ dispose: jest.fn() });
        (vscode.commands.executeCommand as jest.Mock).mockReset().mockResolvedValue(undefined);
        clearFiles();
        (vscode.languages.getDiagnostics as jest.Mock).mockReset().mockReturnValue([]);
    });

    /** Runs a conversion to its end, with the time that its waits need. */
    async function settle(conversion: Promise<ConversionReport>): Promise<ConversionReport> {
        await jest.advanceTimersByTimeAsync(60_000);
        return conversion;
    }

    const startAbsolute = (converter: ImportPathConverter, { document }: LiveDocument) => converter.inTurn(document, () => converter.convertToAbsolutePath(document));
    const startRelative = (converter: ImportPathConverter, { document }: LiveDocument, imports?: { statement: string; line: number }[]) =>
        converter.inTurn(document, () => converter.convertToRelativePath(document, imports));
    const toAbsolute = (live: LiveDocument) => settle(startAbsolute(converterFor(PROJECT), live));
    const toRelative = (live: LiveDocument, projectVersePath: string | null = PROJECT) => settle(startRelative(converterFor(projectVersePath), live));

    describe("previewPath", () => {
        const TIMEOUT_MS = 1_500;
        const preview = (live: LiveDocument, isCancellationRequested = false) => {
            const converter = converterFor(PROJECT);
            const [offered] = converter.offeredConversions(live.document);
            return converter.previewPath(live.document, offered, TIMEOUT_MS, { isCancellationRequested } as vscode.CancellationToken);
        };

        beforeEach(() => {
            (vscode.extensions.getExtension as jest.Mock).mockReturnValue({});
        });

        afterEach(() => {
            (vscode.extensions.getExtension as jest.Mock).mockReset().mockReturnValue(undefined);
        });

        it.each([
            ["absolute", "using { Shop }", `${PROJECT}/Shop`],
            ["relative", `using { ${PROJECT}/Shop }`, "Shop"],
        ])("gives the %s path and writes nothing", async (_target, statement, expected) => {
            const live = new LiveDocument([statement], { Shop: { path: `${PROJECT}/Shop` } }, { folders: ["Shop"], owners: { Shop: [PROJECT] } });

            const path = preview(live);
            await jest.advanceTimersByTimeAsync(TIMEOUT_MS);

            expect(await path).toBe(expected);
            expect(live.lines).toEqual([statement]);
            expect(applyEditMock()).not.toHaveBeenCalled();
        });

        it("gives none for an ambiguous import", async () => {
            const live = new LiveDocument(["using { Shop }"], { Shop: { errors: [ambiguity("Shop", `${PROJECT}/A/Shop`, `${PROJECT}/B/Shop`)] } });

            const path = preview(live);
            await jest.advanceTimersByTimeAsync(TIMEOUT_MS);

            expect(await path).toBeUndefined();
        });

        it("gives none without Epic's extension, and asks nothing", async () => {
            (vscode.extensions.getExtension as jest.Mock).mockReturnValue(undefined);
            const live = new LiveDocument(["using { Shop }"], { Shop: { path: `${PROJECT}/Shop` } });

            expect(await preview(live)).toBeUndefined();
            expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
        });

        it.each(["using { Shop }", `using { ${PROJECT}/Shop }`])("asks nothing about %s when nobody waits", async (statement) => {
            const live = new LiveDocument([statement], { Shop: { path: `${PROJECT}/Shop` } }, { folders: ["Shop"], owners: { Shop: [PROJECT] } });

            const path = preview(live, true);
            await jest.advanceTimersByTimeAsync(TIMEOUT_MS);

            expect(await path).toBeUndefined();
            expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
        });

        it("gives up in time, and then stops asking the compiler", async () => {
            const live = new LiveDocument(["using { Shop }"], {});

            const path = preview(live);
            await jest.advanceTimersByTimeAsync(TIMEOUT_MS);
            expect(await path).toBeUndefined();

            await jest.advanceTimersByTimeAsync(5_000);
            (vscode.commands.executeCommand as jest.Mock).mockClear();
            await jest.advanceTimersByTimeAsync(10_000);
            expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
        });
    });

    describe("convertToAbsolutePath", () => {
        it("takes the module that the compiler resolved, not a namesake", async () => {
            const live = new LiveDocument(
                ["using { /Verse.org }", "using { SpatialMath }"],
                { SpatialMath: { path: "/Verse.org/SpatialMath" } },
                { folders: ["Other/SpatialMath"], owners: { SpatialMath: ["/Verse.org"] } },
            );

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
            const live = new LiveDocument(
                ["using { /Fortnite.com }", "using { Shop }"],
                { Shop: { path: "/Fortnite.com/Shop", errors: [ambiguity("Shop", "/Fortnite.com/Shop", `${PROJECT}/Systems/Shop`), { code: "3614", message: "Not a module" }] } },
                { folders: ["Systems/Shop"], owners: { Shop: ["/Fortnite.com"] } },
            );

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

        it("does not take an error for the text before the last edit", async () => {
            const live = new LiveDocument(["using { Gone }"], { Gone: { errors: [{ code: "3506", message: "Unknown identifier `Gone`" }] }, Shop: { path: `${PROJECT}/Shop` } });
            live.typeUncompiled(["using { Shop }"]);

            expect(await toAbsolute(live)).toMatchObject({ declined: [], conversions: [{ convertedImport: `using { ${PROJECT}/Shop }` }] });
        });

        it("does not take an error of another extension for one of the compiler", async () => {
            const live = new LiveDocument(["using { Shop }"], { Shop: { errors: [{ code: "no-short-import", message: "Use the full path" }] } });

            expect((await toAbsolute(live)).declined[0].reason).toMatch(/^The Verse language server gave no answer/);
        });

        it("writes nothing into a file that was closed after the lookup", async () => {
            const live = new LiveDocument(["using { Shop }"], { Shop: { path: `${PROJECT}/Shop` } });
            const { conversions } = await toAbsolute(live);
            live.close();

            expect(await converterFor(PROJECT).applyConversion(live.document, conversions[0])).toBe(false);
            expect(applyEditMock()).not.toHaveBeenCalled();
        });

        it("does not take an old answer with the same last name", async () => {
            const live = new LiveDocument(["using { A.Shop }"], { "A.Shop": { path: `${PROJECT}/A/Shop` }, "B.Shop": { path: `${PROJECT}/B/Shop` } });
            live.typeUncompiled(["using { B.Shop }"]);

            expect((await toAbsolute(live)).conversions).toMatchObject([{ convertedImport: `using { ${PROJECT}/B/Shop }` }]);
        });

        describe("right after an edit that gives the name another meaning", () => {
            const editedDocument = () => {
                const live = new LiveDocument(["using { UI }"], { UI: { path: "/Fortnite.com/UI" } }, { folders: ["UI"] });
                const converter = converterFor(PROJECT);
                return { live, converter };
            };
            const changeMeaning = (live: LiveDocument) => {
                live.insertLines(1, "# note");
                setTimeout(() => live.mean("UI", `${PROJECT}/UI`), LiveDocument.COMPILE_MS);
            };

            it("waits for the answer of the new compile", async () => {
                const { live, converter } = editedDocument();
                changeMeaning(live);

                expect((await settle(startAbsolute(converter, live))).conversions).toMatchObject([{ isAmbiguous: false, convertedImport: `using { ${PROJECT}/UI }` }]);
            });

            it("offers the module of the present files when no compile shows up", async () => {
                const { live, converter } = editedDocument();
                live.publishes = false;
                live.insertLines(1, "# note");

                expect((await settle(startAbsolute(converter, live))).conversions).toMatchObject([{ isAmbiguous: true, doubt: "outdated", possiblePaths: [`${PROJECT}/UI`] }]);
            });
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
                const report = await converter.convertToAbsolutePath(live.document);
                await converter.applyConversion(live.document, report.conversions[0]);
                return report;
            });
            const second = startAbsolute(converter, live);

            expect([await settle(first), await settle(second)]).toMatchObject([{ declined: [] }, { conversions: [], declined: [], unchanged: 1 }]);
        });

        it("takes the module of an alias in another file, and asks when no file has the alias", async () => {
            const meanings = { Gfx: { path: `${PROJECT}/Graphics` } };
            const live = new LiveDocument(["using { Gfx }"], meanings, { files: { "Systems/aliases.verse": `Gfx := import(${PROJECT}/Graphics)` } });
            expect((await toAbsolute(live)).conversions).toMatchObject([{ convertedImport: `using { ${PROJECT}/Graphics }`, isAmbiguous: false }]);

            expect((await toAbsolute(new LiveDocument(["using { Gfx }"], meanings))).conversions).toMatchObject([{ isAmbiguous: true, possiblePaths: [`${PROJECT}/Graphics`] }]);
        });

        describe("when the server has not read the present files", () => {
            const SHOP = "Shop := module:\n    Count:int = 1\n";
            /** The server says that `Shop` is the one in `Systems`. */
            const stale = (files: Record<string, string>) => new LiveDocument(["using { Shop }"], { Shop: { path: `${PROJECT}/Systems/Shop` } }, { folders: [], files });

            it.each<[string, Record<string, string>, string[]]>([
                ["moved", { "a.verse": SHOP }, ["Shop"]],
                ["is gone", {}, ["Systems/Shop"]],
                ["got a second meaning", { "Systems/a.verse": SHOP, "Shop/a.verse": "" }, ["Systems/Shop", "Shop"]],
            ])("asks for the path of a module that %s", async (_name, files, offered) => {
                expect((await toAbsolute(stale(files))).conversions).toMatchObject([
                    { convertedImport: "", isAmbiguous: true, doubt: "outdated", possiblePaths: offered.map((module) => `${PROJECT}/${module}`) },
                ]);
            });

            it("asks when another file changes during the lookup", async () => {
                const live = stale({ "Systems/a.verse": SHOP });
                const conversion = startAbsolute(converterFor(PROJECT), live);
                showDocuments(live.document, unsavedDocument("Systems/a.verse", ""), unsavedDocument("b.verse", SHOP));

                expect((await settle(conversion)).conversions).toMatchObject([{ isAmbiguous: true, possiblePaths: [`${PROJECT}/Shop`] }]);
            });

            it("asks when a file cannot be read", async () => {
                const live = stale({ "Systems/a.verse": SHOP });
                jest.mocked(vscode.workspace.fs.readFile).mockRejectedValue(new Error("EBUSY"));

                expect((await toAbsolute(live)).conversions).toMatchObject([{ isAmbiguous: true, doubt: "unchecked", possiblePaths: [`${PROJECT}/Systems/Shop`] }]);
            });

            it("asks the server again for the modules outside the project at the second look", async () => {
                const owners: Record<string, string[]> = {};
                let requests = 0;
                const answer = async () => {
                    if (requests++ > 0) owners.Random = ["/Verse.org"];
                };
                const live = new LiveDocument(["using { /Verse.org }", "using { Random }"], { Random: { path: "/Verse.org/Random" } }, { owners, answer });

                expect((await toAbsolute(live)).conversions).toMatchObject([{ isAmbiguous: false, convertedImport: "using { /Verse.org/Random }" }]);
            });

            it("offers the modules of the present files when the server calls other ones ambiguous", async () => {
                const live = new LiveDocument(
                    ["using { Shop }"],
                    { Shop: { errors: [ambiguity("Shop", `${PROJECT}/Systems/Economy/Shop`, `${PROJECT}/Systems/Shop`)] } },
                    { folders: ["Shop", "Systems/Shop"] },
                );

                expect((await toAbsolute(live)).conversions).toMatchObject([{ isAmbiguous: true, doubt: "outdated", possiblePaths: [`${PROJECT}/Systems/Shop`, `${PROJECT}/Shop`] }]);
            });

            it("keeps the path of another package in the pick", async () => {
                const live = new LiveDocument(["using { Shop }"], { Shop: { path: "/other@fortnite.com/other/Shop" } }, { folders: ["Shop"] });

                expect((await toAbsolute(live)).conversions).toMatchObject([{ isAmbiguous: true, possiblePaths: [`${PROJECT}/Shop`, "/other@fortnite.com/other/Shop"] }]);
            });

            it("does not offer a module that is gone, nor a class that the compiler dropped", async () => {
                const old = ambiguity("Shop", "/Fortnite.com/Shop", `${PROJECT}/Systems/Economy/Shop`, `${PROJECT}/Systems/Shop`);
                const live = new LiveDocument(
                    ["using { /Fortnite.com }", "using { Shop }"],
                    { Shop: { path: "/Fortnite.com/Shop", errors: [old, { code: "3614", message: "Not a module" }] } },
                    { folders: ["Systems/Shop"], owners: { Shop: ["/Fortnite.com"] } },
                );

                expect((await toAbsolute(live)).conversions).toMatchObject([{ isAmbiguous: true, doubt: "outdated", possiblePaths: [`${PROJECT}/Systems/Shop`] }]);
            });
        });

        describe.each<[string, string | null, string]>([
            ["another plugin", PROJECT, "C:/Project/Plugins/Other/Content/a.verse"],
            ["a workspace without a project file", null, LiveDocument.FILE],
            ["a folder outside Content", PROJECT, "C:/Project/Feature.verse"],
        ])("in %s, which the check cannot read", (_place, projectVersePath, file) => {
            const convert = (path: string) => settle(startAbsolute(converterFor(projectVersePath), new LiveDocument(["using { Shop }"], { Shop: { path } }, {}, file)));

            it.each(["/other@fortnite.com/other/Shop", "/Fortnite.com/Shop"])("writes %s as the compiler gives it", async (path) => {
                expect((await convert(path)).conversions).toMatchObject([{ isAmbiguous: false, convertedImport: `using { ${path} }` }]);
            });

            it("asks about a path that ends in another name", async () => {
                expect((await convert("/other@fortnite.com/other/Store")).conversions).toMatchObject([{ isAmbiguous: true, doubt: "unchecked", possiblePaths: ["/other@fortnite.com/other/Store"] }]);
            });
        });

        it("writes the path of a module in another plugin, which no list has", async () => {
            const live = new LiveDocument(["using { /other@fortnite.com/other }", "using { Shop }"], { Shop: { path: "/other@fortnite.com/other/Shop" } });

            expect((await toAbsolute(live)).conversions).toMatchObject([{ isAmbiguous: false, convertedImport: "using { /other@fortnite.com/other/Shop }" }]);
        });
    });

    describe("convertToRelativePath", () => {
        const absolute = (path: string) => `using { ${PROJECT}/${path} }`;

        it("writes every import in one edit, and keeps the comment", async () => {
            const live = new LiveDocument([`${absolute("Systems/Economy/Shop")} # stock`, absolute("Bank")], {}, { folders: ["Systems/Economy/Shop", "Bank"] });

            const report = await toRelative(live);

            expect(report).toMatchObject({ unchanged: 0, declined: [], conversions: [{ convertedImport: "using { Shop }" }, { convertedImport: "using { Bank }" }] });
            expect(live.lines).toEqual(["using { Shop } # stock", "using { Bank }"]);
            expect(applyEditMock()).toHaveBeenCalledTimes(1);
        });

        it("converts a module that is declared in a file, in any spelling of the project's path", async () => {
            const live = new LiveDocument(
                ["using { /MyGame@fortnite.com/MyGame/Arena/Rooms }"],
                {},
                { owners: { Arena: [PROJECT] }, files: { "arena.verse": "Arena := module:\n    Rooms := module:\n        Size:int = 1\n" } },
            );

            expect((await toRelative(live)).declined).toEqual([]);
            expect(live.lines).toEqual(["using { Arena.Rooms }"]);
        });

        it("keeps an import whose name a definition of Epic's has too, and converts the others", async () => {
            const kept = absolute("player_ui");
            const live = new LiveDocument([kept, absolute("Bank")], {}, { folders: ["player_ui", "Bank"], owners: { player_ui: ["/UnrealEngine.com/Temporary/UI"] } });

            const report = await toRelative(live);

            expect(live.lines).toEqual([kept, "using { Bank }"]);
            expect(report.conversions).toHaveLength(1);
            expect(report.declined).toEqual([{ originalImport: kept, reason: "'player_ui' could also mean /UnrealEngine.com/Temporary/UI/player_ui." }]);
        });

        it("waits for a server that compiles the last edit", async () => {
            const live = new LiveDocument([absolute("Shop")], {}, { folders: ["Shop"], answer: () => new Promise((resolve) => setTimeout(resolve, 5_000)) });

            await toRelative(live);

            expect(live.lines).toEqual(["using { Shop }"]);
        });

        it("keeps an import whose name is an alias of the file", async () => {
            const live = new LiveDocument(["Shop := import(/Verse.org/Random)", absolute("Shop")], {}, { folders: ["Shop"] });

            expect((await toRelative(live)).declined).toEqual([{ originalImport: absolute("Shop"), reason: "'Shop' is also the name of a module alias in this file." }]);
            expect(applyEditMock()).not.toHaveBeenCalled();
        });

        it("does not count a folder that holds the Content root", async () => {
            const live = new LiveDocument([absolute("Project")], {}, { folders: ["Project"] });

            expect((await toRelative(live)).declined).toEqual([]);
            expect(live.lines).toEqual(["using { Project }"]);
        });

        it("does not take a folder that holds the Content root for the module", async () => {
            const live = new LiveDocument([absolute("Project")], {}, { folders: [] });
            live.files["other.verse"] = "";
            const find = jest.mocked(vscode.workspace.findFiles).getMockImplementation()!;
            jest.mocked(vscode.workspace.findFiles).mockImplementation(async (pattern) => find(pattern === "**/Project/**/*.verse" ? new vscode.RelativePattern(uriOf("."), "**/*.verse") : pattern));

            expect((await toRelative(live)).declined[0].reason).toBe(`No module was found at ${PROJECT}/Project.`);
        });

        it("needs no compile of the last edit when the present files agree", async () => {
            const live = new LiveDocument([absolute("Shop")], {}, { folders: ["Shop"] });
            const converter = converterFor(PROJECT);
            live.publishes = false;
            live.insertLines(1, "# note");

            expect((await settle(startRelative(converter, live))).declined).toEqual([]);
            expect(live.lines[0]).toBe("using { Shop }");
        });

        it.each<[string, Record<string, string>, string]>([
            ["another module has the name", { "Systems/a.verse": "Shop := module:\n    Count:int = 1\n" }, `'Shop' could also mean ${PROJECT}/Systems/Shop.`],
            ["a class has the name", { "Systems/a.verse": "Shop := class:\n    Count:int = 1\n" }, `'Shop' could also mean ${PROJECT}/Systems/Shop.`],
        ])("writes nothing when %s in a file that the server has not read", async (_name, files, reason) => {
            const live = new LiveDocument([absolute("Shop")], {}, { folders: ["Shop"], files });

            expect((await toRelative(live)).declined).toEqual([{ originalImport: absolute("Shop"), reason }]);
            expect(applyEditMock()).not.toHaveBeenCalled();
        });

        it("looks at the imports above the line where the import is now", async () => {
            const files = { "Other/a.verse": "Shop := module:\n    Count:int = 1\n" };
            const live = new LiveDocument([absolute("Other"), absolute("Shop")], {}, { folders: ["Shop"], files });
            const converter = converterFor(PROJECT);
            const before = converter.inTurn(live.document, () => new Promise((resolve) => setTimeout(resolve, 500)));
            const conversion = startRelative(converter, live, [{ statement: absolute("Shop"), line: 1 }]);
            live.insertLines(0, "# note");

            const report = await settle(conversion);
            await before;
            expect(report.declined[0].reason).toBe(`'Shop' could also mean ${PROJECT}/Other/Shop.`);
        });

        it("writes nothing when a module that the server lists is gone", async () => {
            const live = new LiveDocument([absolute("Arena/Rooms")], {}, { owners: { Arena: [PROJECT] }, folders: ["Arena"] });

            expect((await toRelative(live)).declined[0].reason).toBe(`No module was found at ${PROJECT}/Arena/Rooms.`);
        });

        it("writes nothing when a file cannot be read", async () => {
            const live = new LiveDocument([absolute("Shop")], {}, { folders: ["Shop"] });
            jest.mocked(vscode.workspace.fs.readFile).mockRejectedValue(new Error("EBUSY"));

            expect((await toRelative(live)).declined[0].reason).toBe("The project's Verse files could not be read. Try again in a moment.");
        });

        it.each<[string, string, Definitions, string]>([
            ["another folder has the name", "Shop", { folders: ["Shop", "Near/Shop"] }, `'Shop' could also mean ${PROJECT}/Near/Shop.`],
            ["nothing has the name", "Gone", {}, `No module was found at ${PROJECT}/Gone.`],
            ["the server lists nothing yet", "Shop", { folders: ["Shop"], isReady: false }, "The Verse language server did not answer in time. Try again in a moment."],
            [
                "the server is silent",
                "Shop",
                { folders: ["Shop"], answer: () => new Promise((resolve) => setTimeout(resolve, 30_000)) },
                "The Verse language server did not answer in time. Try again in a moment.",
            ],
        ])("writes nothing when %s", async (_case, module, definitions, reason) => {
            const live = new LiveDocument([absolute(module)], {}, definitions);

            expect(await toRelative(live)).toMatchObject({ conversions: [], declined: [{ originalImport: absolute(module), reason }] });
            expect(applyEditMock()).not.toHaveBeenCalled();
        });

        it.each<[string, (live: LiveDocument) => void]>([
            ["changes", (live) => live.insertLines(0, "# mine")],
            ["is closed", (live) => live.close()],
        ])("writes nothing when the file %s during the lookup", async (_case, disturb) => {
            const live = new LiveDocument([absolute("Shop")], {}, { folders: ["Shop"], answer: () => new Promise((resolve) => setTimeout(resolve, 500)) });
            const conversion = startRelative(converterFor(PROJECT), live);
            await jest.advanceTimersByTimeAsync(300);
            disturb(live);

            expect((await settle(conversion)).declined).toEqual([{ originalImport: absolute("Shop"), reason: expect.stringMatching(/^The document may have changed/) }]);
            expect(applyEditMock()).not.toHaveBeenCalled();
        });

        it("runs two conversions of one document one after the other", async () => {
            const live = new LiveDocument([absolute("Shop"), absolute("Bank")], {}, { folders: ["Shop", "Bank"] });
            const converter = converterFor(PROJECT);
            const conversions = live.lines.map((statement, line) => startRelative(converter, live, [{ statement, line }]));

            expect(await Promise.all(conversions.map(settle))).toMatchObject([{ declined: [] }, { declined: [] }]);
            expect(live.lines).toEqual(["using { Shop }", "using { Bank }"]);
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
            const live = new LiveDocument([absolute("Shop")], {}, {}, "C:/Project/Feature.verse");

            expect((await toRelative(live)).declined[0].reason).toBe("This file is not in the project's Content folder.");
        });
    });
});
