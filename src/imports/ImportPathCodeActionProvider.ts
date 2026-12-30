import * as vscode from "vscode";
import { ImportPathConverter } from "./ImportPathConverter";
import { pathConversionCommand } from "./pathConversionCommand";

/**
 * Offers the path conversion of an import in the light bulb menu, for the keyboard
 * and for a user who turned inlay hints off.
 */
export class ImportPathCodeActionProvider implements vscode.CodeActionProvider {
    /** VS Code skips this provider for any other kind. */
    static readonly providedCodeActionKinds: readonly vscode.CodeActionKind[] = [vscode.CodeActionKind.RefactorRewrite];

    constructor(private readonly importPathConverter: ImportPathConverter) {}

    /** The conversion of the import on the line of `range`. None for a selection of several lines, because the action converts one import. */
    provideCodeActions(document: vscode.TextDocument, range: vscode.Range): vscode.CodeAction[] {
        if (range.start.line !== range.end.line) {
            return [];
        }
        return this.importPathConverter
            .offeredConversions(document)
            .filter(({ line }) => line === range.start.line)
            .map((conversion) => {
                const command = pathConversionCommand(document, conversion);
                const action = new vscode.CodeAction(command.title, vscode.CodeActionKind.RefactorRewrite);
                action.command = command;
                return action;
            });
    }
}
