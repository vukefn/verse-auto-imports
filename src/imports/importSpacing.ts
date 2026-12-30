import { rewritableImports, scanModuleImports } from "./ImportScanner";

/** The run of blank lines below the last import. `start` is a line of code when `count` is 0. */
export interface ImportGap {
    start: number;
    count: number;
}

/**
 * The gap between the imports and the code below them, or null when the file has
 * no import or nothing below the last one.
 *
 * A pinned import does not count: the lines below it can be the body of a comment
 * that it opens.
 */
export function gapBelowImports(lines: string[]): ImportGap | null {
    const lastImport = rewritableImports(scanModuleImports(lines)).pop();
    if (!lastImport) {
        return null;
    }
    const start = lastImport.endLine + 1;
    const count = lines.slice(start).findIndex((line) => line.trim() !== "");
    return count === -1 ? null : { start, count };
}
