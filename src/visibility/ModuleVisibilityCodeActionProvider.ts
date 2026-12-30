import * as vscode from "vscode";
import { logger } from "../utils";
import { parseModuleVisibilityMessage } from "./ModuleVisibilityMessage";

/**
 * Offers a quick fix for an import that cannot reach an internal module of the
 * project: to declare that module `<public>`. The edit needs a scan of the
 * workspace, too slow for a lightbulb, so the action carries a command.
 */
export class ModuleVisibilityCodeActionProvider implements vscode.CodeActionProvider {
    /** VS Code skips this provider for any other kind. */
    static readonly providedCodeActionKinds: readonly vscode.CodeActionKind[] = [vscode.CodeActionKind.QuickFix];

    /**
     * One action per diagnostic that names an inaccessible internal module, or
     * undefined when none does.
     */
    provideCodeActions(document: vscode.TextDocument, _range: vscode.Range, context: vscode.CodeActionContext): vscode.CodeAction[] | undefined {
        const actions: vscode.CodeAction[] = [];

        for (const diagnostic of context.diagnostics) {
            const request = parseModuleVisibilityMessage(diagnostic.message);
            if (!request) {
                continue;
            }

            logger.debug("ModuleVisibilityCodeActionProvider", `Offering visibility fix for ${request.targetPath}`);

            const action = new vscode.CodeAction(`Make module '${request.moduleName}' public`, vscode.CodeActionKind.QuickFix);
            action.kind = vscode.CodeActionKind.QuickFix.append("verse.moduleVisibility");
            action.diagnostics = [diagnostic];
            // The request has only Verse paths, and the writer needs a URI to pick
            // the workspace folder.
            action.command = {
                title: "Make Module Public",
                command: "verseAutoImports.makeModulePublic",
                arguments: [request, document.uri],
            };

            actions.push(action);
        }

        return actions.length > 0 ? actions : undefined;
    }
}
