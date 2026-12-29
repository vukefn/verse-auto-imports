import * as path from "path";
import * as vscode from "vscode";
import { ProjectPathHandler } from "../project";
import { ModuleVisibilityWriter } from "../visibility";
import { parseModuleVisibilityMessage } from "../visibility/ModuleVisibilityMessage";
import { applyTextEdits, documentOver } from "./documents";
import { findEpicServer } from "./epicServer";
import { compileVerse } from "./verseCompiler";
import { PROJECT_VERSE_PATH, VerseSources } from "./verseProject";
import { CompileError } from "./verseServer";

const DEFINITIONS_FILE = "_definitions.verse";
/** The error code of every access that visibility forbids. */
const INACCESSIBLE = 3593;

const IMPORTER = "Scripts/main.verse";

/** `Tools` is a folder module, so it is internal until a declaration says otherwise. */
const PROJECT: VerseSources = {
    [IMPORTER]: lines(`using { ${PROJECT_VERSE_PATH}/Gadgets/Tools }`, "", "Read():int = ToolCount"),
    "Gadgets/Tools/tools.verse": lines("ToolCount<public>:int = 1"),
};

/** The definitions file before "Make module public" runs, undefined when there is none, and after it. */
interface DefinitionsCase {
    name: string;
    before?: string;
    after: string;
}

const PUBLIC_TOOLS = lines("Gadgets := module:", "    Tools<public> := module {}");

const CASES: DefinitionsCase[] = [
    { name: "a new file", after: PUBLIC_TOOLS },
    { name: "a block below another declaration", before: lines("Other := module {}"), after: lines("Other := module {}", "") + PUBLIC_TOOLS },
    {
        name: "a block inside a declared parent",
        before: lines("Gadgets := module:", "    Parts<public> := module {}"),
        after: lines("Gadgets := module:", "    Tools<public> := module {}", "    Parts<public> := module {}"),
    },
    { name: "a block inside a declared parent without a body", before: lines("Gadgets := module {}"), after: PUBLIC_TOOLS },
    { name: "a specifier on a declared module", before: lines("Gadgets := module:", "    Tools := module {}"), after: PUBLIC_TOOLS },
];

const server = findEpicServer();

/** The text of every file of every case by URI, so that the cases can run side by side. */
const texts = new Map<string, string>();
const contentFolder = (index: number): string => path.resolve(`project${index}`, "Content");
const uriIn = (index: number, file: string): vscode.Uri => vscode.Uri.file(path.join(contentFolder(index), file));

beforeAll(() => {
    // The workspace folder picks the project, so each case has its own.
    Object.assign(vscode.workspace, { workspaceFolders: CASES.map(({ name }, index) => ({ uri: vscode.Uri.file(contentFolder(index)), name, index })) });
    CASES.forEach(({ before }, index) => {
        const sources = before === undefined ? PROJECT : { ...PROJECT, [DEFINITIONS_FILE]: before };
        Object.entries(sources).forEach(([file, text]) => texts.set(uriIn(index, file).toString(), text));
    });

    jest.mocked(vscode.workspace.findFiles).mockImplementation(async (pattern) => {
        const root = (pattern as unknown as { base: vscode.Uri }).base.toString();
        return CASES.flatMap((_, index) => [...Object.keys(PROJECT), DEFINITIONS_FILE].map((file) => uriIn(index, file))).filter(
            (uri) => uri.toString().startsWith(`${root}/`) && texts.has(uri.toString()),
        );
    });
    jest.mocked(vscode.workspace.fs.stat).mockImplementation(async (uri) => {
        const isFolder = CASES.some((_, index) => vscode.Uri.file(contentFolder(index)).toString() === uri.toString());
        if (!isFolder && !texts.has(uri.toString())) {
            throw new Error("ENOENT");
        }
        return { type: isFolder ? vscode.FileType.Directory : vscode.FileType.File } as vscode.FileStat;
    });
    jest.mocked(vscode.workspace.openTextDocument as (uri: vscode.Uri) => Thenable<vscode.TextDocument>).mockImplementation(async (uri) => ({
        ...documentOver(uri, () => texts.get(uri.toString())!),
        version: 1,
    }));
    jest.mocked(vscode.workspace.applyEdit).mockImplementation(async (edit) => {
        for (const [uri, edits] of edit.entries()) {
            texts.set(uri.toString(), applyTextEdits(texts.get(uri.toString()) ?? "", edits));
        }
        return true;
    });
});

test.concurrent.each(CASES.map((definitions, index) => ({ ...definitions, index })))("Make module public: $name", async ({ before, after, index }) => {
    const sources = before === undefined ? PROJECT : { ...PROJECT, [DEFINITIONS_FILE]: before };
    const { errors } = await compileVerse(server, sources);
    const requests = errors.flatMap(({ message }) => parseModuleVisibilityMessage(message) ?? []);
    if (requests.length !== 1 || errors.some(({ code }) => Number(code) !== INACCESSIBLE)) {
        throw new Error(`The case is wrong: before the fix it needs one error that the fix reads, and no error but what follows from it\n${report(errors)}`);
    }

    const projectPathHandler = {
        getProjectVersePath: async () => PROJECT_VERSE_PATH,
        getRootPluginName: async () => null,
        getProjectFileDirectory: async () => null,
    } as unknown as ProjectPathHandler;
    await new ModuleVisibilityWriter(projectPathHandler).makeModulePublic(requests[0], uriIn(index, IMPORTER));

    const written = texts.get(uriIn(index, DEFINITIONS_FILE).toString());
    expect(written).toBe(after);
    const { errors: left } = await compileVerse(server, { ...PROJECT, [DEFINITIONS_FILE]: written! });
    if (left.length > 0) {
        throw new Error(`The project has errors after the fix\n${report(left)}\n\n${DEFINITIONS_FILE}:\n${written}`);
    }
});

function lines(...text: string[]): string {
    return text.join("\n") + "\n";
}

function report(errors: readonly CompileError[]): string {
    return errors.map(({ file, code, message, range }) => `${file}:${range.start.line + 1} ${code} ${message}`).join("\n");
}
