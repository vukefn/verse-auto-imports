import type { TextDocument } from "vscode";

/**
 * The result of `read` for the text that the document has now. A lookup takes
 * time in which the user can type, so `read` runs again until the document
 * stays the same from its start to its end.
 */
export async function readUnchanged<T>(document: Pick<TextDocument, "version">, read: () => Promise<T>): Promise<T> {
    for (;;) {
        const { version } = document;
        const result = await read();
        if (document.version === version) {
            return result;
        }
    }
}
