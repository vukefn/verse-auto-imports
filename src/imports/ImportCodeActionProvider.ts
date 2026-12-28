import * as vscode from "vscode";
import { logger, settingsFor } from "../utils";
import { DiagnosticPosition, ImportSuggestion, QualifiedNameReplacement, QualifiedNameSuggestion } from "../types";
import { ImportHandler } from "./ImportHandler";
import { SymbolLookup } from "./SymbolLookup";

/**
 * Turns the imports a Verse diagnostic suggests into quick fixes, and the types
 * it lists for an ambiguous identifier into replacements for that identifier.
 *
 * The suggestions come from the diagnostic's own message, so a compiler error
 * naming neither produces no action.
 *
 * Every action carries a command rather than an edit: VS Code applies an
 * action's edit without a version check, and an auto-import can change the
 * document while the menu is open.
 */
export class ImportCodeActionProvider implements vscode.CodeActionProvider {
    /**
     * Declared to the registration so VS Code skips this provider whenever a
     * kind outside quick fixes is requested. Without it a refactor or source
     * action menu runs the async extraction below for a request this provider
     * can never serve.
     */
    static readonly providedCodeActionKinds: readonly vscode.CodeActionKind[] = [vscode.CodeActionKind.QuickFix];

    constructor(
        private outputChannel: vscode.OutputChannel,
        private importHandler: ImportHandler,
    ) {}

    /**
     * A quick fix for everything the diagnostics at this range suggest, or
     * undefined when they suggest nothing.
     *
     * The first import of each diagnostic is marked preferred, so which
     * suggestion the editor offers first depends on the sort. None is marked
     * when several modules fit the compiler's text and no mapping names one.
     */
    async provideCodeActions(document: vscode.TextDocument, range: vscode.Range, context: vscode.CodeActionContext, token: vscode.CancellationToken): Promise<vscode.CodeAction[] | undefined> {
        const codeActions: vscode.CodeAction[] = [];
        const config = settingsFor(document.uri);
        const sortAlphabetically = config.get<boolean>("quickFix.sortAlphabetically", false);
        // Only a caller with no registered setting behind it, such as a test,
        // ever sees this fallback - config.get returns the registered default
        // otherwise, and package.json registers false.
        const showDescriptions = config.get<boolean>("quickFix.showDescriptions", false);

        // Every cursor move near a diagnostic re-requests code actions. Stop
        // before the extraction for a result the editor will discard.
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
                    qualifiedNameActions = this.createQualifiedNameActions(diagnostic, document, sortAlphabetically);
                    suggestions = await this.importHandler.extractImportSuggestions(diagnostic.message, document, symbols);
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

            const sortedSuggestions = this.sortSuggestions(suggestions, sortAlphabetically);

            logger.debug("ImportCodeActionProvider", `Creating ${sortedSuggestions.length} quick fix action(s) for diagnostic`);

            const hasPreferred = sortedSuggestions[0].isConfigured || !sortedSuggestions.some(({ isOneOfSeveralOwners }) => isOneOfSeveralOwners);
            sortedSuggestions.forEach((suggestion, index) => {
                const action = this.createQuickFixAction(
                    suggestion,
                    diagnostic,
                    document,
                    index === 0 && hasPreferred, // isPreferred
                    showDescriptions,
                );
                codeActions.push(action);
            });
        }

        return codeActions.length > 0 ? codeActions : undefined;
    }

    /**
     * A new array of the suggestions, alphabetized by statement or left in the
     * order the extractor produced them, with a configured one always first
     * because the first is the preferred fix. The input is not modified.
     */
    private sortSuggestions(suggestions: ImportSuggestion[], sortAlphabetically: boolean): ImportSuggestion[] {
        const byStatement = (a: ImportSuggestion, b: ImportSuggestion): number => (sortAlphabetically ? a.importStatement.localeCompare(b.importStatement) : 0);
        return [...suggestions].sort((a, b) => Number(b.isConfigured ?? false) - Number(a.isConfigured ?? false) || byStatement(a, b));
    }

    /**
     * One replacement for each type an ambiguous identifier can refer to, the
     * configured one first. Only that one is preferred: without a mapping
     * nothing says which type the user means.
     *
     * Empty when the text at the diagnostic is no longer the identifier, since
     * a diagnostic outlives the edit that moved or fixed its code.
     */
    private createQualifiedNameActions(diagnostic: vscode.Diagnostic, document: vscode.TextDocument, sortAlphabetically: boolean): vscode.CodeAction[] {
        const suggestions = this.importHandler.extractQualifiedNameSuggestions(diagnostic.message, document.uri);
        if (suggestions.length === 0 || document.getText(diagnostic.range) !== suggestions[0].identifier) {
            return [];
        }

        const byName = (a: QualifiedNameSuggestion, b: QualifiedNameSuggestion): number => (sortAlphabetically ? a.qualifiedName.localeCompare(b.qualifiedName) : 0);
        const sorted = [...suggestions].sort((a, b) => Number(b.isConfigured) - Number(a.isConfigured) || byName(a, b));

        const position: DiagnosticPosition = { line: diagnostic.range.start.line, character: diagnostic.range.start.character };
        const lineText = document.lineAt(position.line).text;

        return sorted.map(({ identifier, qualifiedName, isConfigured }) => {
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

    private createQuickFixAction(suggestion: ImportSuggestion, diagnostic: vscode.Diagnostic, document: vscode.TextDocument, isPreferred: boolean, showDescriptions: boolean): vscode.CodeAction {
        const position = { line: diagnostic.range.start.line, character: diagnostic.range.start.character };
        const { moduleChain } = suggestion;
        const isMove = !moduleChain && this.importHandler.canMoveImportUp(document, suggestion.importStatement, position);

        let title = `${isMove ? "Move import up" : "Add import"}: ${suggestion.importStatement}`;
        if (showDescriptions && suggestion.description) {
            title += ` (${suggestion.description})`;
        }

        if (showDescriptions && suggestion.confidence !== "high") {
            const indicator = suggestion.confidence === "medium" ? "[medium confidence]" : "[low confidence]";
            title = `${indicator} ${title}`;
        }

        const action = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);

        action.isPreferred = isPreferred;
        action.kind = vscode.CodeActionKind.QuickFix.append("verse.import");
        action.diagnostics = [diagnostic];

        // The diagnostic's start position travels with the statement: placement
        // reads it to tell a pinned import that failed to resolve, and so needs
        // this import above it, from one that merely has the form of a
        // consumer. A plain object rather than the vscode.Position, so nothing
        // downstream depends on a vscode class crossing the command boundary.
        action.command = {
            title: isMove ? "Move Import Up" : "Add Import",
            command: isMove ? "verseAutoImports.moveImportUp" : "verseAutoImports.addSingleImport",
            arguments: [document, suggestion.importStatement, position, ...(moduleChain ? [moduleChain] : [])],
        };

        return action;
    }
}
