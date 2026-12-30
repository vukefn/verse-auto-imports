import * as vscode from "vscode";
import { CompileTracker } from "./CompileTracker";
import { CompilerAnswer, ERROR_AMBIGUOUS, ERROR_NOT_A_MODULE, askCompiler, isCompilerAvailable, isDecided, lookupTimeout } from "./compilerAnswers";
import { endsInReference, referenceSegments } from "./importPaths";
import { ScannedImport } from "./ImportScanner";
import { LINE_SPLIT } from "./lineClassification";

/** How long the lookup waits for the compile of the last edit. */
const COMPILE_TIMEOUT_MS = 10_000;

interface NamePlace {
    /** The import path as written. */
    reference: string;
    line: number;
    column: number;
    lineText: string;
}

/**
 * The absolute paths of the modules that the relative ones of a document's
 * imports mean, by the compiler's answers. Undefined when one of them is
 * ambiguous or gets no certain answer, because the others alone would hide that
 * the document can import another module too.
 */
export async function resolveRelativeImports(document: vscode.TextDocument, imports: readonly ScannedImport[], compileTracker: CompileTracker): Promise<string[] | undefined> {
    const relative = imports.filter(({ path }) => !path.startsWith("/"));
    if (relative.length === 0) {
        return [];
    }
    const lines = document.getText().split(LINE_SPLIT);
    const places = relative.flatMap((scanned) => placeOfName(scanned, lines) ?? []);
    if (places.length < relative.length || !isCompilerAvailable()) {
        return undefined;
    }

    // Right after an edit the server answers from the text before it. No await
    // without an edit, so that a cut cannot come before the first question.
    if (!compileTracker.isCurrent()) {
        await compileTracker.whenCompiled(COMPILE_TIMEOUT_MS);
    }

    const positions = () => {
        const now = document.getText().split(LINE_SPLIT);
        return places.map(({ line, column, lineText }) => (now[line] === lineText ? new vscode.Position(line, column) : undefined));
    };
    // Kept, because a cut or a closed document takes the later answers away.
    const known: (CompilerAnswer | undefined)[] = places.map(() => undefined);
    const isComplete = (answers: readonly CompilerAnswer[]) => {
        const current = positions();
        answers.forEach((answer, i) => {
            if (isDecided(answer)) known[i] = answer;
        });
        return known.every((answer, i) => answer !== undefined || current[i] === undefined);
    };
    await askCompiler(document, positions, isComplete, lookupTimeout(document.uri));

    const paths = known.flatMap((answer, i) => {
        const isUncertain = answer?.errors.some(({ code }) => code === ERROR_AMBIGUOUS || code === ERROR_NOT_A_MODULE);
        // Another name means that the server still answers from an older text.
        return answer?.path && !isUncertain && endsInReference(answer.path, places[i].reference) ? [answer.path] : [];
    });
    return paths.length === relative.length ? paths : undefined;
}

/** Where the last name of an import's path stands, which is the one that the compiler has to be asked about. */
function placeOfName({ path, startLine, endLine }: ScannedImport, lines: readonly string[]): NamePlace | undefined {
    const nameOffset = referenceSegments(path).slice(-1)[0]?.offset ?? 0;
    // Not a part of a longer path on the same line.
    const wholePath = new RegExp(`(?<![\\w.'/])${path.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}(?![\\w.'])`);
    for (let line = startLine; line <= endLine; line++) {
        const column = lines[line].search(wholePath);
        if (column !== -1) {
            return { reference: path, line, column: column + nameOffset, lineText: lines[line] };
        }
    }
    return undefined;
}
