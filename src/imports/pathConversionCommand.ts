import * as vscode from "vscode";
import type { OfferedConversion } from "./ImportPathConverter";

const COMMANDS = {
    absolute: { title: "Use absolute path", command: "verseAutoImports.convertToAbsolutePath" },
    relative: { title: "Use relative path", command: "verseAutoImports.convertToRelativePath" },
} as const;

/**
 * The command that converts one import. Its arguments are plain JSON values,
 * because a command link in a hover text can carry no others.
 */
export function pathConversionCommand(document: vscode.TextDocument, { statement, line, target }: OfferedConversion): vscode.Command {
    return { ...COMMANDS[target], arguments: [document.uri.toString(), statement, line] };
}

/** The hover text of a conversion: a link that runs it and, when it is known, the path that the import would become. */
export function pathConversionHover({ title, command, arguments: args }: vscode.Command, path?: string): vscode.MarkdownString {
    // Encoded twice, because VS Code decodes the arguments of a command link twice, and
    // the URI in them has escapes of its own, such as the one for "#" in a folder name.
    // encodeURIComponent keeps parentheses, and one of them can end a Markdown link.
    const encodedArgs = encodeURIComponent(encodeURIComponent(JSON.stringify(args)))
        .replace(/\(/g, "%28")
        .replace(/\)/g, "%29");
    const hover = new vscode.MarkdownString(`[${title}](command:${command}?${encodedArgs})`);
    hover.isTrusted = { enabledCommands: [command] };
    return path === undefined ? hover : hover.appendCodeblock(path, "verse");
}
