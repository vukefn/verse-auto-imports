import * as vscode from "vscode";
import { CompilerAnswer, ERROR_AMBIGUOUS, ERROR_NOT_A_MODULE, askCompiler, isCompilerAvailable, isDecided } from "./compilerAnswers";
import { referenceSegments } from "./importPaths";
import { ScannedImport } from "./ImportScanner";
import { LINE_SPLIT } from "./lineClassification";

/** How long the lookup goes on after the server gave its first answers. */
const LOOKUP_TIMEOUT_MS = 10_000;

interface NamePlace {
    line: number;
    column: number;
    lineText: string;
}

/**
 * The absolute paths of the modules that the relative ones of a document's
 * imports mean, by the compiler's answers. Without those that are ambiguous, get no
 * answer or are edited meanwhile, and empty without Epic's extension.
 */
export async function resolveRelativeImports(document: vscode.TextDocument, imports: readonly ScannedImport[]): Promise<string[]> {
    const lines = document.getText().split(LINE_SPLIT);
    const places = imports.flatMap((scanned) => (scanned.path.startsWith("/") ? [] : (placeOfName(scanned, lines) ?? [])));
    if (places.length === 0 || !isCompilerAvailable()) {
        return [];
    }

    const positions = () => {
        const now = document.getText().split(LINE_SPLIT);
        return places.map(({ line, column, lineText }) => (now[line] === lineText ? new vscode.Position(line, column) : undefined));
    };
    const isComplete = (answers: readonly CompilerAnswer[]) => {
        const current = positions();
        return answers.every((answer, i) => isDecided(answer) || current[i] === undefined);
    };
    const answers = await askCompiler(document, positions, isComplete, () => LOOKUP_TIMEOUT_MS);
    return answers.flatMap(({ path, errors }) => (path === null || errors.some(({ code }) => code === ERROR_AMBIGUOUS || code === ERROR_NOT_A_MODULE) ? [] : [path]));
}

/** Where the last name of an import's path stands, which is the one that the compiler has to be asked about. */
function placeOfName({ path, startLine, endLine }: ScannedImport, lines: readonly string[]): NamePlace | undefined {
    const nameOffset = referenceSegments(path).slice(-1)[0]?.offset ?? 0;
    // Not a part of a longer path on the same line.
    const wholePath = new RegExp(`(?<![\\w.'/])${path.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}(?![\\w.'])`);
    for (let line = startLine; line <= endLine; line++) {
        const column = lines[line].search(wholePath);
        if (column !== -1) {
            return { line, column: column + nameOffset, lineText: lines[line] };
        }
    }
    return undefined;
}
