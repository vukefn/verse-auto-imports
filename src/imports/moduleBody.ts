import { findExplicitModuleDeclarations, ModuleDeclaration } from "../visibility/moduleDeclarations";
import { allUsingPaths } from "./ImportScanner";
import { classifyLines, LINE_SPLIT } from "./lineClassification";

/** The body of a module, as a place for an import. */
export interface ModuleBody {
    /** The 0-based line below the module's head, where an import can go. */
    firstLine: number;
    /** The indent of the body's members. */
    indent: string;
    /** The paths that the body itself imports. */
    importedPaths: ReadonlySet<string>;
}

/** The declaration of the module that `chain` names in its file, outermost name first. */
export function declarationOf(chain: readonly string[], declarations: readonly ModuleDeclaration[]): ModuleDeclaration | undefined {
    return declarations.find((declaration) => declaration.chain.length === chain.length && declaration.chain.every((name, index) => name === chain[index]));
}

/**
 * The body of the module that `chain` names, or undefined when the text has no
 * such module or its members do not stand on indented lines below its head.
 */
export function findModuleBody(text: string, chain: readonly string[]): ModuleBody | undefined {
    const declaration = declarationOf(chain, findExplicitModuleDeclarations(text));
    if (!declaration || !(declaration.bodyStyle === ":" || declaration.bodyStyle === "{")) {
        return undefined;
    }

    const lines = text.split(LINE_SPLIT);
    const classifications = classifyLines(lines);
    const beforeBody = text.slice(0, declaration.bodyStart);
    const headLine = beforeBody.split("\n").length - 1;
    const headEnd = declaration.bodyStart - (beforeBody.lastIndexOf("\n") + 1);
    const firstLine = headLine + 1;
    const firstMember = classifications.findIndex(({ kind }, line) => line >= firstLine && kind === "code");
    if (firstMember === -1 || classifications[firstLine].continuesCommentAbove || classifications[headLine].masked.slice(headEnd).trim() !== "") {
        return undefined;
    }

    const indent = indentAt(lines[firstMember]);
    if (indent.length <= indentAt(lines[headLine]).length) {
        return undefined;
    }
    const end = classifications.findIndex(({ kind }, line) => line > firstMember && kind === "code" && indentAt(lines[line]).length < indent.length);
    const body = lines.slice(firstMember, end === -1 ? undefined : end);
    return { firstLine, indent, importedPaths: new Set(allUsingPaths(ownLines(body, indent))) };
}

/**
 * The lines of a body without the deeper ones, which can hold the imports of a
 * module inside it. A `using` keeps its deeper lines, because its path can
 * stand there.
 */
function ownLines(body: string[], indent: string): string[] {
    let isUsing = false;
    return body.filter((line) => {
        const isMember = indentAt(line) === indent;
        if (isMember && !line.trimStart().startsWith("{")) {
            isUsing = /^using\b/.test(line.trimStart());
        }
        return isMember || isUsing;
    });
}

function indentAt(line: string): string {
    return line.slice(0, line.length - line.trimStart().length);
}
