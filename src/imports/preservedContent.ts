import { DiagnosticPositionsByPath } from "../types";
import { ImportFormatter } from "./ImportFormatter";
import { addPathAbove, attachedCommentStart, highestDiagnosed, insertionSplices, lineBelowImports, newPaths, PathsByLine, readPlacementText } from "./importPlacement";
import { detectEol } from "./lineEndings";
import { RebuildOptions } from "./RebuildOptions";
import { spliceLines } from "./textSplices";

/**
 * The document text with each additional path added and no existing line
 * changed, or null when every path is already imported.
 *
 * A path goes below the last import, or directly above the highest import that a
 * diagnostic asking for it was reported on.
 */
export function buildPreservedContent(
    formatter: ImportFormatter,
    text: string,
    additionalPaths: string[],
    options: RebuildOptions,
    diagnosticPositionsByPath: DiagnosticPositionsByPath,
): string | null {
    const document = readPlacementText(text);
    const { lines, imports, headerEnd } = document;

    const extraPaths = newPaths(additionalPaths, imports);
    if (extraPaths.length === 0) {
        return null;
    }

    const lineBelowLast = Math.max(lineBelowImports(imports, document), headerEnd);
    const pathsByLine: PathsByLine = new Map();
    for (const path of extraPaths) {
        const consumer = highestDiagnosed(imports, path, diagnosticPositionsByPath);
        addPathAbove(pathsByLine, consumer ? attachedCommentStart(consumer, document) : lineBelowLast, path);
    }

    // The first imports of a file need a blank line before the code below them.
    const splices = insertionSplices(formatter, pathsByLine, options).map((splice) =>
        imports.length === 0 && splice.start < lines.length ? { ...splice, newLines: [...splice.newLines, ""] } : splice,
    );
    return spliceLines(text, splices, detectEol(text) ?? options.fallbackEol ?? "\n");
}
