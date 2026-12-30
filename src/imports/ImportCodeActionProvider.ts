import * as vscode from "vscode";
import { logger } from "../utils";
import { DiagnosticPosition, ImportSuggestion, QualifiedNameReplacement } from "../types";
import { ImportHandler } from "./ImportHandler";
import { SymbolLookup } from "./SymbolLookup";

/** Whether something other than the user settles the choice for this suggestion. */
function isSettled({ isConfigured, isFromPasteSource }: { isConfigured?: boolean; isFromPasteSource?: boolean }): boolean {
    return Boolean(isConfigured || isFromPasteSource);
}

/** A copy of the suggestions with the settled ones first, because the first is the preferred fix. */
function settledFirst<T extends { isConfigured?: boolean; isFromPasteSource?: boolean }>(suggestions: readonly T[]): T[] {
    return [...suggestions].sort((a, b) => Number(isSettled(b)) - Number(isSettled(a)));
}

/**
 * Turns the imports a Verse diagnostic suggests into quick fixes, and the types it
 * lists for an ambiguous identifier into replacements for that identifier.
 *
 * Every action carries a command rather than an edit: VS Code applies an action's
 * edit without a version check, and an auto-import can change the document while
 * the menu is open.
 */
export class ImportCodeActionProvider implements vscode.CodeActionProvider {
    /**
     * VS Code skips this provider for any other kind, so a refactor menu does not
     * start the lookups below.
     */
    static readonly providedCodeActionKinds: readonly vscode.CodeActionKind[] = [vscode.CodeActionKind.QuickFix];

    constructor(private importHandler: ImportHandler) {}

    /**
     * A quick fix for everything the diagnostics at this range suggest, or
     * undefined when they suggest nothing. The first import of each diagnostic is
     * preferred, except when several modules fit the compiler's text and neither a
     * mapping nor the source of pasted code names one.
     */
    async provideCodeActions(document: vscode.TextDocument, _range: vscode.Range, context: vscode.CodeActionContext, token: vscode.CancellationToken): Promise<vscode.CodeAction[] | undefined> {
        const codeActions: vscode.CodeAction[] = [];

        // Every cursor move near a diagnostic asks again, and the editor drops the
        // older results.
        if (token.isCancellationRequested) {
            return undefined;
        }

        // All at once, so that the menu waits for the time limit of a lookup
        // one time and not one time for each diagnostic.
        const symbols = new SymbolLookup();
        const fixes = await Promise.all(
            context.diagnostics.map(async (diagnostic) => {
                // Caught here so that one diagnostic that fails leaves the
                // quick fixes of the others in the menu.
                let qualifiedNameActions: vscode.CodeAction[] = [];
                let suggestions: ImportSuggestion[] = [];
                try {
                    qualifiedNameActions = this.createQualifiedNameActions(diagnostic, document);
                    suggestions = await this.importHandler.suggestImportsFor(diagnostic, document, symbols);
                } catch (error) {
                    logger.error("ImportCodeActionProvider", `Error creating quick fixes for diagnostic: ${diagnostic.message}`, error);
                }
                return { diagnostic, qualifiedNameActions, suggestions };
            }),
        );

        for (const { diagnostic, qualifiedNameActions, suggestions } of fixes) {
            codeActions.push(...qualifiedNameActions);

            if (suggestions.length === 0) {
                continue;
            }

            const sortedSuggestions = settledFirst(suggestions);

            logger.debug("ImportCodeActionProvider", `Creating ${sortedSuggestions.length} quick fix action(s) for diagnostic`);

            const hasPreferred = isSettled(sortedSuggestions[0]) || !sortedSuggestions.some(({ isOneOfSeveralOwners }) => isOneOfSeveralOwners);
            sortedSuggestions.forEach((suggestion, index) => {
                const action = this.createQuickFixAction(
                    suggestion,
                    diagnostic,
                    document,
                    index === 0 && hasPreferred, // isPreferred
                );
                codeActions.push(action);
            });
        }

        return codeActions.length > 0 ? codeActions : undefined;
    }

    /**
     * One replacement for each type an ambiguous identifier can refer to, the
     * configured one first. Only that one is preferred: without a mapping
     * nothing says which type the user means.
     *
     * Empty when the text at the diagnostic is no longer the identifier, since
     * a diagnostic outlives the edit that moved or fixed its code.
     */
    private createQualifiedNameActions(diagnostic: vscode.Diagnostic, document: vscode.TextDocument): vscode.CodeAction[] {
        const suggestions = this.importHandler.extractQualifiedNameSuggestions(diagnostic.message, document.uri);
        if (suggestions.length === 0 || document.getText(diagnostic.range) !== suggestions[0].identifier) {
            return [];
        }

        const position: DiagnosticPosition = { line: diagnostic.range.start.line, character: diagnostic.range.start.character };
        const lineText = document.lineAt(position.line).text;

        return settledFirst(suggestions).map(({ identifier, qualifiedName, isConfigured }) => {
            const replacement: QualifiedNameReplacement = { identifier, qualifiedName, position, lineText };
            const action = new vscode.CodeAction(`Replace with ${qualifiedName}`, vscode.CodeActionKind.QuickFix);
            action.isPreferred = isConfigured;
            action.diagnostics = [diagnostic];
            action.command = {
                title: "Replace with Qualified Name",
                command: "verseAutoImports.replaceWithQualifiedName",
                arguments: [document, replacement],
            };
            return action;
        });
    }

    private createQuickFixAction(suggestion: ImportSuggestion, diagnostic: vscode.Diagnostic, document: vscode.TextDocument, isPreferred: boolean): vscode.CodeAction {
        const position = { line: diagnostic.range.start.line, character: diagnostic.range.start.character };
        const { moduleChain } = suggestion;
        const isMove = !moduleChain && this.importHandler.canMoveImportUp(document, suggestion.importStatement, position);

        const title = `${isMove ? "Move import up" : "Add import"}: ${suggestion.importStatement}`;
        const action = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);

        action.isPreferred = isPreferred;
        action.kind = vscode.CodeActionKind.QuickFix.append("verse.import");
        action.diagnostics = [diagnostic];

        // Placement needs the position to find the import that must stay below this
        // one. A plain object, because the command must not depend on a vscode
        // class.
        action.command = {
            title: isMove ? "Move Import Up" : "Add Import",
            command: isMove ? "verseAutoImports.moveImportUp" : "verseAutoImports.addSingleImport",
            arguments: [document, suggestion.importStatement, position, ...(moduleChain ? [moduleChain] : [])],
        };

        return action;
    }
}
