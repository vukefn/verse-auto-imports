import * as vscode from "vscode";
import type { ProjectPathHandler } from "../../project";
import { ImportPathCodeActionProvider } from "../ImportPathCodeActionProvider";
import { ImportPathConverter } from "../ImportPathConverter";
import { ImportPathInlayHintsProvider } from "../ImportPathInlayHintsProvider";

const RELATIVE = "using { Gadgets.Tools }";
const ABSOLUTE = "using { /mygame@fortnite.com/mygame/Gadgets }";
const ALIAS = "Gfx := import(/mygame@fortnite.com/mygame/Systems/Graphics)";

function documentWith(text: string, fsPath = "C:\\project\\Content\\Main.verse"): vscode.TextDocument {
    const lines = text.split(/\r?\n/);
    return {
        getText: () => text,
        lineAt: (line: number) => ({ text: lines[line] }),
        lineCount: lines.length,
        uri: vscode.Uri.file(fsPath),
        languageId: "verse",
    } as unknown as vscode.TextDocument;
}

function editorOf(document: vscode.TextDocument, line: number): vscode.TextEditor {
    return { document, selection: { active: new vscode.Position(line, 0) } } as unknown as vscode.TextEditor;
}

function setActiveEditor(editor: vscode.TextEditor | undefined): void {
    (vscode.window as { activeTextEditor: vscode.TextEditor | undefined }).activeTextEditor = editor;
}

function useSettings(settings: Record<string, unknown>): void {
    (vscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
        get: (key: string, fallback?: unknown) => settings[key] ?? fallback,
        inspect: () => undefined,
        update: jest.fn(),
    });
}

const converter = () => new ImportPathConverter({} as ProjectPathHandler);
const provider = () => new ImportPathInlayHintsProvider(converter());
const linesOf = (start: number, end: number) => new vscode.Range(new vscode.Position(start, 0), new vscode.Position(end, 0));

/** Each hint as "line:column text". */
function shown(hints: vscode.InlayHint[]): string[] {
    return hints.map(({ position, label }) => `${position.line}:${position.character} ${(label as vscode.InlayHintLabelPart[]).map(({ value }) => value).join("")}`);
}

beforeEach(() => {
    jest.clearAllMocks();
    useSettings({});
});

afterEach(() => {
    setActiveEditor(undefined);
});

describe("path conversion hints on every import", () => {
    beforeEach(() => useSettings({ "pathConversion.inlayHintVisibility": "always" }));

    it.each([
        ["a dotted import", RELATIVE, [`0:${RELATIVE.length} Use absolute path`]],
        ["an import of one name", "using { Features }", ["0:18 Use absolute path"]],
        ["an absolute path of the project", ABSOLUTE, [`0:${ABSOLUTE.length} Use relative path`]],
        ["a built-in module", "using { /Verse.org/Simulation }", []],
        ["a name that is a module alias of the file", `${ALIAS}\nusing { Gfx }`, []],
        ["an import beside an alias", `${ALIAS}\n${RELATIVE}`, [`1:${RELATIVE.length} Use absolute path`]],
        ["an import inside a block comment", `<#\n${RELATIVE}\n#>`, []],
        ["an import inside a module body", `MyModule := module:\n    ${RELATIVE}`, []],
        ["an import whose line opens a block comment", `${RELATIVE} <#\nnote\n#>`, []],
        ["the text of a CRLF line, after its comment and before its blanks", `${RELATIVE} # note  \r\n`, [`0:${RELATIVE.length + 7} Use absolute path`]],
    ])("for %s", (_name, text, expected) => {
        expect(shown(provider().provideInlayHints(documentWith(text), linesOf(0, 9)))).toEqual(expected);
    });

    it("leaves out the lines that VS Code did not ask about", () => {
        expect(shown(provider().provideInlayHints(documentWith(`${RELATIVE}\n${ABSOLUTE}`), linesOf(1, 9)))).toEqual([`1:${ABSOLUTE.length} Use relative path`]);
    });

    it("shows none when the setting is off", () => {
        useSettings({ "pathConversion.inlayHintVisibility": "always", "pathConversion.enableInlayHints": false });

        expect(provider().provideInlayHints(documentWith(RELATIVE), linesOf(0, 9))).toEqual([]);
    });
});

describe("path conversion hints on the line of the cursor", () => {
    const TEXT = `${RELATIVE}\n${ABSOLUTE}\n\ncode()`;

    it("shows only the hint of that line", () => {
        const document = documentWith(TEXT);
        setActiveEditor(editorOf(document, 1));

        expect(shown(provider().provideInlayHints(document, linesOf(0, 9)))).toEqual([`1:${ABSOLUTE.length} Use relative path`]);
    });

    it("shows none in a file that is not the active one, also with the same name", () => {
        setActiveEditor(editorOf(documentWith(TEXT, "C:\\project\\Content\\UI\\Main.verse"), 0));

        expect(provider().provideInlayHints(documentWith(TEXT), linesOf(0, 9))).toEqual([]);
    });

    /** Moves the cursor through `lines`, and returns the lines after which new hints were asked for. */
    function refreshesOn(lines: number[]): number[] {
        const document = documentWith(TEXT);
        const hints = provider();
        const [[onSelection]] = (vscode.window.onDidChangeTextEditorSelection as jest.Mock).mock.calls;
        const refreshes: number[] = [];
        let current = -1;
        hints.onDidChangeInlayHints(() => {
            refreshes.push(current);
            hints.provideInlayHints(document, linesOf(0, 9));
        });
        for (current of lines) {
            const textEditor = editorOf(document, current);
            setActiveEditor(textEditor);
            onSelection({ textEditor });
        }
        return refreshes;
    }

    it("asks for new hints when the cursor enters or leaves an import, and at no other move", () => {
        expect(refreshesOn([3, 2, 1, 1, 0, 2, 3])).toEqual([1, 0, 2]);
    });

    it("asks for none when every import has its hint", () => {
        useSettings({ "pathConversion.inlayHintVisibility": "always" });

        expect(refreshesOn([0, 1, 2])).toEqual([]);
    });

    it("stops listening when it is disposed", () => {
        const registrars = [vscode.workspace.onDidChangeConfiguration, vscode.window.onDidChangeActiveTextEditor, vscode.window.onDidChangeTextEditorSelection] as unknown as jest.Mock[];
        const pathConverter = converter();
        registrars.forEach((registrar) => registrar.mockClear());

        new ImportPathInlayHintsProvider(pathConverter).dispose();

        for (const registrar of registrars) {
            expect(registrar.mock.results).toHaveLength(1);
            expect(registrar.mock.results[0].value.dispose).toHaveBeenCalledTimes(1);
        }
    });
});

describe("the hover text of a hint", () => {
    const token = { isCancellationRequested: false } as vscode.CancellationToken;

    /** The hint on the first line of `text`, and its resolution with what the preview answers. */
    function hintOf(text: string, preview: string | undefined): { hover: vscode.MarkdownString; resolve: () => Promise<vscode.InlayHint> } {
        useSettings({ "pathConversion.inlayHintVisibility": "always" });
        const pathConverter = converter();
        jest.spyOn(pathConverter, "previewPath").mockResolvedValue(preview);
        const hints = new ImportPathInlayHintsProvider(pathConverter);
        const [hint] = hints.provideInlayHints(documentWith(text), linesOf(0, 9));
        return { hover: hint.tooltip as vscode.MarkdownString, resolve: () => hints.resolveInlayHint(hint, token) };
    }

    it("has the link and, below it, the new path", async () => {
        const { tooltip } = await hintOf(RELATIVE, "/mygame@fortnite.com/mygame/Gadgets/Tools").resolve();

        expect((tooltip as vscode.MarkdownString).value).toMatch(
            /^\[Use absolute path\]\(command:verseAutoImports\.convertToAbsolutePath\?\S+\)\n```verse\n\/mygame@fortnite\.com\/mygame\/Gadgets\/Tools\n```\n$/,
        );
    });

    it("has the link alone when the path is not known, and lets VS Code ask again", async () => {
        const { hover, resolve } = hintOf(ABSOLUTE, undefined);

        await expect(resolve()).rejects.toBeInstanceOf(vscode.CancellationError);
        expect(hover.value).toMatch(/^\[Use relative path\]\(command:verseAutoImports\.convertToRelativePath\?\S+\)$/);
    });

    it("can run its own command only, with the arguments of the import", () => {
        const statement = `${RELATIVE} # a) "note" (b 50%25`;
        const { value, isTrusted } = hintOf(statement, undefined).hover;

        expect(isTrusted).toEqual({ enabledCommands: ["verseAutoImports.convertToAbsolutePath"] });
        const args = /\?([^()\s]+)\)$/.exec(value)![1];
        expect(JSON.parse(decodeURIComponent(decodeURIComponent(args)))).toEqual([documentWith(statement).uri.toString(), statement, 0]);
    });
});

describe("a cursor on a line that is no import", () => {
    it("scans no file for a hint or for the light bulb", () => {
        const document = documentWith(`${RELATIVE}\ncode := 1`);
        const pathConverter = converter();
        const scan = jest.spyOn(pathConverter, "offeredConversions");
        setActiveEditor(editorOf(document, 1));

        expect(new ImportPathInlayHintsProvider(pathConverter).provideInlayHints(document, linesOf(0, 9))).toEqual([]);
        expect(new ImportPathCodeActionProvider(pathConverter).provideCodeActions(document, linesOf(1, 1))).toEqual([]);
        expect(scan).not.toHaveBeenCalled();
    });
});

describe("the light bulb action", () => {
    const actions = (range: vscode.Range) => new ImportPathCodeActionProvider(converter()).provideCodeActions(documentWith(`${RELATIVE}\nusing { /Verse.org/Simulation }`), range);

    it("converts the import on the line of the cursor, also with the hints off", () => {
        useSettings({ "pathConversion.enableInlayHints": false });

        expect(actions(linesOf(0, 0))).toMatchObject([
            { title: "Use absolute path", kind: vscode.CodeActionKind.RefactorRewrite, command: { command: "verseAutoImports.convertToAbsolutePath", arguments: [expect.any(String), RELATIVE, 0] } },
        ]);
    });

    it("is absent on a built-in module and for several lines", () => {
        expect(actions(linesOf(1, 1))).toEqual([]);
        expect(actions(linesOf(0, 1))).toEqual([]);
    });
});
