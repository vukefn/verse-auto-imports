import * as vscode from "vscode";
import { documentEol, LineEnding } from "./lineEndings";

/** How a rebuild of the import block writes it. */
export interface RebuildOptions {
    preferDotSyntax: boolean;
    sortAlphabetically: boolean;
    /** See ImportFormatter.groupAndFormatImports. */
    importGrouping: string;
    /** The line ending for a text that has no line break. LF when absent. */
    fallbackEol?: LineEnding;
}

/** The rebuild options that the settings of `document` ask for. */
export function rebuildOptionsFrom(config: vscode.WorkspaceConfiguration, document: vscode.TextDocument): RebuildOptions {
    return {
        preferDotSyntax: config.get<string>("behavior.importSyntax", "curly") === "dot",
        sortAlphabetically: config.get<boolean>("behavior.sortImportsAlphabetically", true),
        importGrouping: config.get<string>("behavior.importGrouping", "none"),
        fallbackEol: documentEol(document),
    };
}
