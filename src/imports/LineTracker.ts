import * as vscode from "vscode";

/** Follows the lines of a document through the edits that are made to it. */
export class LineTracker implements vscode.Disposable {
    private changes: vscode.TextDocumentContentChangeEvent[] = [];
    private readonly subscription: vscode.Disposable;

    constructor(uri: vscode.Uri) {
        const key = uri.toString();
        this.subscription = vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
            // The changes of one event are listed from the bottom up, so each
            // one can be read as if it came after those before it.
            if (document.uri.toString() === key) this.changes.push(...contentChanges);
        });
    }

    /** Counts from the document as it is now. */
    restart(): void {
        this.changes = [];
    }

    /**
     * Where a line of the document at the start of the tracking is now, or
     * undefined when an edit replaced it together with a line beside it. The
     * line can hold another text, because an edit inside it does not move it.
     */
    lineNow(line: number): number | undefined {
        let current = line;
        for (const { range, text } of this.changes) {
            const { start, end } = range;
            const isBefore = end.line < current || (end.line === current && end.character === 0);
            if (isBefore) {
                current += text.split(/\r\n|\r|\n/).length - 1 - (end.line - start.line);
            } else if (start.line < current || (start.line === current && start.character === 0 && end.line > current)) {
                return undefined;
            }
        }
        return current;
    }

    dispose(): void {
        this.subscription.dispose();
    }
}
