import * as vscode from "vscode";

export type LineEnding = "\r\n" | "\n";

/** The dominant line ending of a text, or null when it has no line break. A tie gives LF. */
export function detectEol(text: string): LineEnding | null {
    const crlf = (text.match(/\r\n/g) ?? []).length;
    const lf = (text.match(/\n/g) ?? []).length - crlf;
    if (crlf === 0 && lf === 0) {
        return null;
    }
    return crlf > lf ? "\r\n" : "\n";
}

/** The line ending VS Code writes new lines with in this document. */
export function documentEol(document: vscode.TextDocument): LineEnding {
    return document.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
}

/**
 * The line ending that every write into the document must use. The text decides
 * before `document.eol`: with an ending that the text does not have, a rebuild
 * never equals its input.
 */
export function resolveEol(document: vscode.TextDocument, text: string): LineEnding {
    return detectEol(text) ?? documentEol(document);
}
