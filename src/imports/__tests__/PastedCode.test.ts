import * as vscode from "vscode";
import { ImportSuggestion } from "../../types";
import { ImportCodeActionProvider } from "../ImportCodeActionProvider";
import { ImportHandler } from "../ImportHandler";
import { COPY_MIME_TYPE, PastedCode, spansAfter } from "../PastedCode";

const EPIC = "/UnrealEngine.com/Temporary/SpatialMath";
const VERSE = "/Verse.org/SpatialMath";
const MESSAGE = `Unknown identifier \`vector3\`. Did you forget to specify one of:\nusing { ${VERSE} }\nusing { ${EPIC} }`;
const COPIED = "    Place:vector3 = vector3{}\n";

/** A document whose edits reach the listeners of the extension, as in VS Code. */
class FakeDocument {
    readonly uri: vscode.Uri;
    version = 1;
    constructor(
        name: string,
        private text: string,
    ) {
        this.uri = vscode.Uri.file(`/Project/Content/${name}`);
    }
    getText = (): string => this.text;
    offsetAt = ({ line, character }: { line: number; character: number }): number =>
        this.text
            .split("\n")
            .slice(0, line)
            .reduce((sum, { length }) => sum + length + 1, character);

    replace(rangeOffset: number, rangeLength: number, text: string): void {
        this.edit([{ rangeOffset, rangeLength, text }]);
    }

    /** Makes the changes as one event, listed from the bottom up. */
    edit(contentChanges: { rangeOffset: number; rangeLength: number; text: string }[]): void {
        for (const { rangeOffset, rangeLength, text } of contentChanges) {
            this.text = this.text.slice(0, rangeOffset) + text + this.text.slice(rangeOffset + rangeLength);
        }
        this.version++;
        const event = { document: this, contentChanges };
        jest.mocked(vscode.workspace.onDidChangeTextDocument).mock.calls.forEach(([listener]) => listener(event as unknown as vscode.TextDocumentChangeEvent));
    }

    get asDocument(): vscode.TextDocument {
        return this as unknown as vscode.TextDocument;
    }
}

class FakeDataTransfer {
    private readonly items = new Map<string, vscode.DataTransferItem>();
    get = (type: string) => this.items.get(type);
    set = (type: string, item: vscode.DataTransferItem) => void this.items.set(type, item);

    get asDataTransfer(): vscode.DataTransfer {
        return this as unknown as vscode.DataTransfer;
    }
}

function copy(pastedCode: PastedCode, source: FakeDocument, text = COPIED): FakeDataTransfer {
    const clipboard = new FakeDataTransfer();
    clipboard.set("text/plain", new vscode.DataTransferItem(text));
    pastedCode.prepareDocumentPaste(source.asDocument, [], clipboard.asDataTransfer);
    return clipboard;
}

/** Pastes at the end of the document. */
async function paste(pastedCode: PastedCode, target: FakeDocument, clipboard: FakeDataTransfer, text = COPIED): Promise<void> {
    const token = { isCancellationRequested: false } as vscode.CancellationToken;
    if (clipboard.get(COPY_MIME_TYPE)) {
        expect(await pastedCode.provideDocumentPasteEdits(target.asDocument, [], clipboard.asDataTransfer, undefined, token)).toBeUndefined();
    }
    target.replace(target.getText().length, 0, text);
}

function diagnosticAt(document: FakeDocument, offset: number, message = MESSAGE): vscode.Diagnostic {
    const before = document.getText().slice(0, offset).split("\n");
    const start = new vscode.Position(before.length - 1, before[before.length - 1].length);
    return { message, range: new vscode.Range(start, start) } as vscode.Diagnostic;
}

describe("PastedCode", () => {
    let relativeImports: jest.Mock<Promise<string[] | undefined>, [vscode.TextDocument]>;
    let pastedCode: PastedCode;
    let handler: ImportHandler;
    let target: FakeDocument;

    beforeEach(() => {
        jest.mocked(vscode.workspace.onDidChangeTextDocument).mockClear();
        relativeImports = jest.fn().mockResolvedValue([]);
        pastedCode = new PastedCode(relativeImports);
        handler = new ImportHandler(pastedCode);
        target = new FakeDocument("target.verse", "Before:vector3 = vector3{}\n");
    });

    afterEach(() => {
        jest.restoreAllMocks();
        pastedCode.dispose();
    });

    const marked = async (offset = target.getText().lastIndexOf("vector3"), message = MESSAGE): Promise<(string | undefined)[]> => {
        const suggestions = await handler.suggestImportsFor(diagnosticAt(target, offset, message), target.asDocument);
        return suggestions.filter(({ isFromPasteSource }) => isFromPasteSource).map(({ absolutePath }) => absolutePath);
    };

    it.each([
        ["the import that settles the name", `using { ${EPIC} }\n`, [EPIC]],
        ["another import too", `using { /Verse.org/Random }\nusing. ${VERSE}\n`, [VERSE]],
        ["both modules", `using { ${EPIC} }\nusing { ${VERSE} }\n`, []],
        ["neither module", "using { /Verse.org/Random }\n", []],
        ["no import", "", []],
    ])("settles a name from a file with %s", async (_case, imports, expected) => {
        await paste(pastedCode, target, copy(pastedCode, new FakeDocument("source.verse", imports + COPIED)));

        expect(await marked()).toEqual(expected);
    });

    it("puts no mark on a copy from a file without imports", () => {
        expect(copy(pastedCode, new FakeDocument("source.verse", COPIED)).get(COPY_MIME_TYPE)).toBeUndefined();
    });

    it("leaves a name outside the pasted code to the user, also after an edit above it", async () => {
        await paste(pastedCode, target, copy(pastedCode, new FakeDocument("source.verse", `using { ${EPIC} }\n`)));
        target.replace(0, 0, "# A comment\n");

        expect(await marked(target.getText().indexOf("vector3"))).toEqual([]);
        expect(await marked()).toEqual([EPIC]);
    });

    it("forgets pasted code that is removed, and does not take the next text for a paste", async () => {
        const clipboard = copy(pastedCode, new FakeDocument("source.verse", `using { ${EPIC} }\n`));
        const start = target.getText().length;
        await paste(pastedCode, target, clipboard);
        target.replace(start, COPIED.length, "");
        target.replace(start, 0, COPIED);

        expect(await marked()).toEqual([]);
    });

    it("takes no other text than the copied one for the paste", async () => {
        await paste(pastedCode, target, copy(pastedCode, new FakeDocument("source.verse", `using { ${EPIC} }\n`)), "Typed:vector3 = vector3{}\n");

        expect(await marked()).toEqual([]);
    });

    it("does not take typed text for a paste that was cancelled", async () => {
        const clipboard = copy(pastedCode, new FakeDocument("source.verse", `using { ${EPIC} }\n`));
        await paste(pastedCode, target, clipboard, "vector3");

        expect(await marked()).toEqual([]);
    });

    it("leaves a pasted name that the user completes to the user", async () => {
        const source = new FakeDocument("source.verse", `using { ${EPIC} }\n`);
        await paste(pastedCode, target, copy(pastedCode, source, "vec"), "vec");
        target.replace(target.getText().length, 0, "tor3");

        expect(await marked()).toEqual([]);
    });

    it("knows the paste when VS Code changed its indentation", async () => {
        await paste(pastedCode, target, copy(pastedCode, new FakeDocument("source.verse", `using { ${EPIC} }\n`)), COPIED.trimStart());

        expect(await marked()).toEqual([EPIC]);
    });

    it("compares the module of a relative import and not its text", async () => {
        const project = "/vukefn@fortnite.com/MyGame";
        const message = `Unknown identifier \`vector3\`. Did you forget to specify one of:\nusing { ${project}/A/Math }\nusing { ${project}/B/Math }`;
        relativeImports.mockResolvedValue(["/VukeFN@fortnite.com/mygame/B/Math"]);
        await paste(pastedCode, target, copy(pastedCode, new FakeDocument("source.verse", "using { Math }\n")));

        expect(await marked(undefined, message)).toEqual([`${project}/B/Math`]);
    });

    it.each([
        ["is not certain", () => Promise.resolve(undefined)],
        ["cannot be looked up", () => Promise.reject(new Error("no server"))],
    ])("settles nothing when a relative import of the source file %s", async (_case, answer) => {
        relativeImports.mockImplementation(answer);
        await paste(pastedCode, target, copy(pastedCode, new FakeDocument("source.verse", `using { ${EPIC} }\nusing { Math }\n`)));

        expect(await marked()).toEqual([]);
    });

    it("settles nothing when the module of a suggestion is not known", async () => {
        await paste(pastedCode, target, copy(pastedCode, new FakeDocument("source.verse", `using { ${EPIC} }\n`)));
        const suggestions = [{ importStatement: `using { ${EPIC} }`, absolutePath: EPIC }, { importStatement: "using { Math }" }] as ImportSuggestion[];
        const start = target.getText().lastIndexOf("vector3");

        expect(await pastedCode.markSourceModule(suggestions, target.uri, { start, end: start + 7 })).toBe(suggestions);
    });

    it("settles nothing while the lookup runs, and announces its result", async () => {
        jest.useFakeTimers();
        try {
            let answer: (paths: string[]) => void = () => {};
            relativeImports.mockReturnValue(new Promise((resolve) => (answer = resolve)));
            const late = jest.fn();
            pastedCode.onDidResolveLate(late);
            await paste(pastedCode, target, copy(pastedCode, new FakeDocument("source.verse", `using { ${EPIC} }\nusing { Math }\n`)));

            const early = marked();
            await jest.advanceTimersByTimeAsync(1_000);
            expect(await early).toEqual([]);
            expect(late).not.toHaveBeenCalled();

            answer(["/Verse.org/Random"]);
            await jest.advanceTimersByTimeAsync(0);
            expect(late).toHaveBeenCalledWith(target.uri);
            expect(await marked()).toEqual([EPIC]);
        } finally {
            jest.useRealTimers();
        }
    });

    it("shares a lookup that still runs, and asks again at a copy after it ended", async () => {
        const source = new FakeDocument("source.verse", "using { Math }\n");
        copy(pastedCode, source);
        copy(pastedCode, source);
        expect(relativeImports).toHaveBeenCalledTimes(1);

        await new Promise(process.nextTick);
        relativeImports.mockResolvedValue([EPIC]);
        await paste(pastedCode, target, copy(pastedCode, source));
        expect(await marked()).toEqual([EPIC]);
    });

    it("leaves a name that is typed or pasted later inside the pasted code to the user", async () => {
        await paste(pastedCode, target, copy(pastedCode, new FakeDocument("source.verse", `using { ${EPIC} }\n`)));
        const inside = target.getText().lastIndexOf("Place");
        target.replace(inside, 0, "Other:vector3\n    ");

        expect(await marked(target.getText().indexOf("vector3", inside))).toEqual([]);
        expect(await marked()).toEqual([EPIC]);
    });

    it("knows a paste of one line for each cursor, also with a blank line", async () => {
        const text = "A:int = 1\n\nB:vector3 = vector3{}";
        const clipboard = copy(pastedCode, new FakeDocument("source.verse", `using { ${EPIC} }\n`), text);
        await pastedCode.provideDocumentPasteEdits(target.asDocument, [], clipboard.asDataTransfer, undefined, { isCancellationRequested: false } as vscode.CancellationToken);
        const end = target.getText().length;
        const lines = text.split("\n").reverse();
        target.edit(lines.map((line) => ({ rangeOffset: end, rangeLength: 0, text: line })));

        expect(await marked()).toEqual([EPIC]);
    });

    it("lets a configured mapping decide", async () => {
        await paste(pastedCode, target, copy(pastedCode, new FakeDocument("source.verse", `using { ${EPIC} }\n`)));
        const suggestions = [{ isConfigured: true, absolutePath: VERSE }, { absolutePath: EPIC }] as ImportSuggestion[];

        const name = target.getText().lastIndexOf("vector3");
        expect(await pastedCode.markSourceModule(suggestions, target.uri, { start: name, end: name + 7 })).toBe(suggestions);
    });

    it("offers the module of the source file as the first and preferred quick fix", async () => {
        await paste(pastedCode, target, copy(pastedCode, new FakeDocument("source.verse", `using { ${EPIC} }\n`)));
        const diagnostic = diagnosticAt(target, target.getText().lastIndexOf("vector3"));
        const context = { diagnostics: [diagnostic] } as unknown as vscode.CodeActionContext;

        const actions = await new ImportCodeActionProvider(handler).provideCodeActions(target.asDocument, diagnostic.range, context, {} as vscode.CancellationToken);

        expect(actions?.map(({ title, isPreferred }) => [title, isPreferred])).toEqual([
            [`Add import: using { ${EPIC} }`, true],
            [`Add import: using { ${VERSE} }`, false],
        ]);
    });

    it("works without a paste API, and with one that throws", () => {
        const languages = vscode.languages as unknown as Record<string, unknown>;
        expect(languages.registerDocumentPasteEditProvider).toBeUndefined();
        languages.registerDocumentPasteEditProvider = () => {
            throw new Error("Extension CANNOT use API proposal: documentPaste.");
        };
        try {
            expect(() => new PastedCode(relativeImports).dispose()).not.toThrow();
        } finally {
            delete languages.registerDocumentPasteEditProvider;
        }
    });
});

describe("spansAfter", () => {
    const span = { start: 10, end: 20 };
    const at = (start: number, end: number) => ({ start, end });

    it.each([
        ["above it", { rangeOffset: 2, rangeLength: 3, text: "a" }, [at(8, 18)]],
        ["at its start", { rangeOffset: 10, rangeLength: 0, text: "ab" }, [at(12, 22)]],
        ["inside it", { rangeOffset: 12, rangeLength: 2, text: "abcd" }, [at(10, 12), at(16, 22)]],
        ["at its end", { rangeOffset: 20, rangeLength: 0, text: "ab" }, [at(10, 20)]],
        ["below it", { rangeOffset: 25, rangeLength: 1, text: "ab" }, [at(10, 20)]],
        ["over its start", { rangeOffset: 8, rangeLength: 4, text: "a" }, [at(9, 17)]],
        ["over its end", { rangeOffset: 18, rangeLength: 5, text: "abc" }, [at(10, 18)]],
        ["over all of it", { rangeOffset: 10, rangeLength: 10, text: "abc" }, []],
    ])("follows an edit %s", (_case, change, expected) => {
        expect(spansAfter(span, change)).toEqual(expected);
    });
});
