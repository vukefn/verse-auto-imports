import * as vscode from "vscode";

/**
 * Runs the writes to one document one after the other.
 *
 * A writer reads the text, computes an edit from it and applies the edit, and
 * applyEdit accepts no document version. Of two overlapping writes, the second
 * would thus land at coordinates that the first has moved.
 */
export class WriteQueue {
    /** The last queued write of each document, keyed on its URI. A document with none has no entry. */
    private readonly last = new Map<string, Promise<void>>();

    /**
     * Runs `write` when every write queued before it for `document` has settled.
     *
     * `write` must include the read of the document. It must not queue a write of
     * its own for the same document and wait for it, because that one waits for
     * `write`. There is no time limit: a write that never settles holds all the
     * later ones.
     */
    run<T>(document: vscode.TextDocument, write: () => Promise<T>): Promise<T> {
        const key = document.uri.toString();
        const result = (this.last.get(key) ?? Promise.resolve()).then(write);

        // Never rejects, so that a failed write does not stop the ones behind it.
        const settled: Promise<void> = result.then(
            () => undefined,
            () => undefined,
        );
        this.last.set(key, settled);

        void settled.then(() => {
            if (this.last.get(key) === settled) {
                this.last.delete(key);
            }
        });

        return result;
    }
}
