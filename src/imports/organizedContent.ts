import { DiagnosticPositionsByPath } from "../types";
import { ImportFormatter } from "./ImportFormatter";
import {
    addPathAbove,
    attachedCommentStart,
    headerLineCount,
    highestDiagnosed,
    insertionSplices,
    lineBelowImports,
    mayCross,
    newPaths,
    PathsByLine,
    PlacementText,
    readPlacementText,
} from "./importPlacement";
import { allUsingPaths, pinnedImports, rewritableImports, ScannedImport } from "./ImportScanner";
import { classifyLines, LINE_SPLIT } from "./lineClassification";
import { detectEol } from "./lineEndings";
import { moveImportsUp } from "./moveImportsUp";
import { RebuildOptions } from "./RebuildOptions";
import { LineSplice, spliceLines } from "./textSplices";

/**
 * The document text with its module imports and the additional paths in one
 * block below the file header: deduplicated, grouped, sorted and formatted per
 * `options`. Null when there is nothing to organize.
 *
 * These imports stay out of the block:
 * - A pinned import, see ScannedImport. The block holds no second copy of its
 *   path where removing one is safe, see withoutPinnedDuplicates.
 * - An import that would cross one of those on its way up, see groundedPaths. An
 *   additional path that may not cross one goes directly below it.
 *
 * An additional path goes above the import that a diagnostic asking for it was
 * reported on, and so does an existing import below that one.
 */
export function buildOrganizedContent(
    formatter: ImportFormatter,
    text: string,
    additionalPaths: string[],
    options: RebuildOptions,
    diagnosticPositionsByPath: DiagnosticPositionsByPath,
): string | null {
    const eol = detectEol(text) ?? options.fallbackEol ?? "\n";
    const moved = moveImportsUp({ text, diagnosticPositionsByPath }, eol);
    // The header is read from the original text, because a comment that a move
    // brought to the top belongs to its import. Nothing moves into the header.
    const document: PlacementText = { ...readPlacementText(moved.text), headerEnd: headerLineCount(classifyLines(text.split(LINE_SPLIT))) };
    const { lines, imports, headerEnd } = document;

    const movable = rewritableImports(imports);
    const extraPaths = newPaths(additionalPaths, imports);
    if (movable.length === 0 && extraPaths.length === 0) {
        return null;
    }

    const pinned = pinnedImports(imports);
    const grounded = groundedPaths(pinned, movable);
    const hoisted = movable.filter((imp) => !grounded.has(imp.path));
    const fixed = [...pinned, ...movable.filter((imp) => grounded.has(imp.path))];
    const blockImports = withoutPinnedDuplicates(hoisted, pinned, [...allUsingPaths(lines), ...extraPaths]);

    const { blockPaths, pathsByLine } = placeExtraPaths(extraPaths, blockImports, fixed, document, moved.diagnosticPositionsByPath);
    const block = blockLines(formatter, blockPaths, blockImports, document, options);

    const removedLines = new Set<number>();
    for (const imp of hoisted) {
        for (let line = attachedCommentStart(imp, document); line <= imp.endLine; line++) {
            removedLines.add(line);
        }
    }
    // The blank lines at the head of the body go too, up to its first content.
    let bodyStart = headerEnd;
    while (bodyStart < lines.length && !pathsByLine.has(bodyStart) && (removedLines.has(bodyStart) || lines[bodyStart].trim() === "")) {
        removedLines.add(bodyStart);
        bodyStart++;
    }
    const hasBody = bodyStart < lines.length || pathsByLine.size > 0;

    const splices: LineSplice[] = [...removedLines].map((line) => ({ start: line, endExclusive: line + 1, newLines: [] }));
    if (block.length > 0) {
        splices.push({ start: headerEnd, endExclusive: headerEnd, newLines: hasBody ? [...block, ""] : block });
    }
    splices.push(...insertionSplices(formatter, pathsByLine, options));
    return spliceLines(moved.text, splices, eol);
}

/**
 * The paths among `movable` that keep their lines, because on the way to the
 * block they would cross a fixed import that they may not cross. Such an import
 * is itself fixed, and can hold the ones below it.
 *
 * The result has paths and not imports, because the block is built from a set of
 * paths: a copy of a grounded path would be deleted and not written again.
 */
function groundedPaths(pinned: ScannedImport[], movable: ScannedImport[]): Set<string> {
    const grounded = new Set<string>();
    for (;;) {
        const fixed = [...pinned, ...movable.filter((imp) => grounded.has(imp.path))];
        const held = movable.filter((imp) => !grounded.has(imp.path) && fixed.some((other) => other.startLine < imp.startLine && !mayCross(other.path, imp.path)));
        if (held.length === 0) {
            return grounded;
        }
        held.forEach((imp) => grounded.add(imp.path));
    }
}

/**
 * `hoisted` without the imports that a pinned one repeats, where the file can
 * lose them.
 *
 * Code sees an import anywhere in the file, but a relative `using` resolves only
 * through the ones above it. The pinned copy can be below such a `using`, so
 * every path of the file, `usingPaths`, must be absolute. A local-scope `using`
 * counts as relative too: a duplicate that stays is legal Verse, and a lost
 * provider is a file that does not compile.
 */
function withoutPinnedDuplicates(hoisted: ScannedImport[], pinned: ScannedImport[], usingPaths: string[]): ScannedImport[] {
    if (usingPaths.some((path) => ImportFormatter.resolvesAgainstScopeAbove(path))) {
        return hoisted;
    }
    const pinnedPaths = new Set(pinned.map((imp) => imp.path));
    return hoisted.filter((imp) => !pinnedPaths.has(imp.path));
}

/** The paths of the block in the order before the sort, and the extra paths that a fixed import keeps out of it. */
function placeExtraPaths(
    extraPaths: string[],
    blockImports: ScannedImport[],
    fixed: ScannedImport[],
    document: PlacementText,
    diagnosticPositionsByPath: DiagnosticPositionsByPath,
): { blockPaths: string[]; pathsByLine: PathsByLine } {
    const blockPaths = blockImports.map((imp) => imp.path);
    const pathsByLine: PathsByLine = new Map();
    for (const path of extraPaths) {
        const consumer = highestDiagnosed(blockImports, path, diagnosticPositionsByPath);
        if (consumer) {
            blockPaths.splice(blockPaths.indexOf(consumer.path), 0, path);
            continue;
        }
        const holders = fixed.filter((imp) => !mayCross(imp.path, path));
        const lineBelowHolders = lineBelowImports(holders, document);
        if (lineBelowHolders === -1) {
            blockPaths.push(path);
            continue;
        }
        // The diagnostic wins over the holders: below the import that it is on,
        // the new one would not fix the error.
        const fixedConsumer = highestDiagnosed(fixed, path, diagnosticPositionsByPath);
        addPathAbove(pathsByLine, fixedConsumer ? attachedCommentStart(fixedConsumer, document) : lineBelowHolders, path);
    }
    return { blockPaths: [...new Set(blockPaths)], pathsByLine };
}

/** The lines of the block, with the comments above and after each of `blockImports` back on its statement. */
function blockLines(formatter: ImportFormatter, blockPaths: string[], blockImports: ScannedImport[], document: PlacementText, options: RebuildOptions): string[] {
    // Keyed on the statement, which is all that is left of an import after the
    // sort. Copies of one path become one statement, which gets all their comments.
    const commentsByStatement = new Map<string, { above: string[]; trailing: string[] }>();
    for (const imp of blockImports) {
        const statement = formatter.formatImportStatement(imp.path, options.preferDotSyntax);
        const comments = commentsByStatement.get(statement) ?? { above: [], trailing: [] };
        comments.above.push(...document.lines.slice(attachedCommentStart(imp, document), imp.startLine));
        if (imp.trailingComment) {
            comments.trailing.push(imp.trailingComment);
        }
        commentsByStatement.set(statement, comments);
    }

    return formatter.groupAndFormatImports(blockPaths, options.preferDotSyntax, options.sortAlphabetically, options.importGrouping).flatMap((statement) => {
        const { above, trailing } = commentsByStatement.get(statement) ?? { above: [], trailing: [] };
        return [...above, [statement, ...trailing].join(" ")];
    });
}
