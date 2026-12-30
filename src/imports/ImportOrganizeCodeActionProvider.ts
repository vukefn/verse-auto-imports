import * as vscode from "vscode";
import { logger } from "../utils";

/**
 * Puts Optimize Imports behind VS Code's own Organize Imports: Shift+Alt+O, the
 * Source Action menu, and `editor.codeActionsOnSave`. The action carries a command
 * and not an edit, so that both do the same work.
 */
export class ImportOrganizeCodeActionProvider implements vscode.CodeActionProvider {
    /** VS Code skips this provider for any other kind. */
    static readonly providedCodeActionKinds: readonly vscode.CodeActionKind[] = [vscode.CodeActionKind.SourceOrganizeImports];

    /** The organize action, always: it changes nothing in a block that is already organized. */
    provideCodeActions(document: vscode.TextDocument): vscode.CodeAction[] {
        logger.debug("ImportOrganizeCodeActionProvider", "Offering the organize imports source action");

        const action = new vscode.CodeAction("Organize Imports", vscode.CodeActionKind.SourceOrganizeImports);

        action.command = {
            title: "Organize Imports",
            command: "verseAutoImports.organizeImportsInDocument",
            arguments: [document],
        };

        return [action];
    }
}
