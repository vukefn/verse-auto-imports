import * as path from "path";
import * as vscode from "vscode";
import { CompileError } from "./verseServer";

/** A document of VS Code over a text that can change: `currentText` is asked again at each read. */
export function documentOver(uri: vscode.Uri, currentText: () => string): vscode.TextDocument {
    return {
        uri,
        languageId: "verse",
        eol: currentText().includes("\r\n") ? vscode.EndOfLine.CRLF : vscode.EndOfLine.LF,
        getText: (range?: vscode.Range) => {
            const text = currentText();
            const offset = offsetsIn(text);
            return range ? text.slice(offset(range.start), offset(range.end)) : text;
        },
        lineAt: (line: number) => ({ text: currentText().split(/\r?\n/)[line] }),
    } as vscode.TextDocument;
}

/** The diagnostic that VS Code shows for an error of the compiler. */
export function toDiagnostic({ code, message, range }: CompileError): vscode.Diagnostic {
    return { code, message, range, severity: vscode.DiagnosticSeverity.Error } as vscode.Diagnostic;
}

/** A function that gives the offset in `text` of a position. */
function offsetsIn(text: string): (position: vscode.Position) => number {
    const lineStarts = [0, ...[...text.matchAll(/\r\n|\n/g)].map((lineEnd) => lineEnd.index + lineEnd[0].length)];
    return ({ line, character }) => (line < lineStarts.length ? lineStarts[line] + character : text.length);
}

/** `text` after `edits`, which all name positions in the text as it was, as VS Code applies them. */
export function applyTextEdits(text: string, edits: readonly vscode.TextEdit[]): string {
    const offsetAt = offsetsIn(text);

    let result = "";
    let cursor = 0;
    const byPosition = edits.map(({ range, newText }) => ({ start: offsetAt(range.start), end: offsetAt(range.end), newText })).sort((a, b) => a.start - b.start);
    for (const { start, end, newText } of byPosition) {
        if (start < cursor) {
            throw new Error("Overlapping ranges are not allowed");
        }
        result += text.slice(cursor, start) + newText;
        cursor = end;
    }
    return result + text.slice(cursor);
}

/** The files that VS Code finds for every Verse file, or for the search of a symbol lookup, `**\/<folder>/**\/*.verse`. Throws for another pattern. */
export function filesMatching(pattern: string, files: readonly string[], contentFolder: string): vscode.Uri[] {
    const uriOf = (file: string) => vscode.Uri.file(path.join(contentFolder, file));
    if (pattern === "**/*.verse") return files.map(uriOf);
    const folder = /^\*\*\/([^/*]+)\/\*\*\/\*\.verse$/.exec(pattern)?.[1];
    if (folder === undefined) {
        throw new Error(`The compile test cannot search for ${pattern}`);
    }
    return files.filter((file) => file.split("/").slice(0, -1).includes(folder)).map(uriOf);
}
