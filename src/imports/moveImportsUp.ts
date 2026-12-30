import { DiagnosticPositionsByPath } from "../types";
import { ImportFormatter } from "./ImportFormatter";
import { attachedCommentStart, highestDiagnosed, readPlacementText } from "./importPlacement";
import { rewritableImports } from "./ImportScanner";
import { LineEnding } from "./lineEndings";
import { spliceLines } from "./textSplices";

/** Lines [start, endExclusive) that go above line `target`. */
interface LineMove {
    start: number;
    endExclusive: number;
    target: number;
}

/** A text, and where the diagnostics behind each missing path are in it. */
export interface DiagnosedText {
    text: string;
    diagnosticPositionsByPath: DiagnosticPositionsByPath;
}

/**
 * `diagnosed` with each import moved up that a diagnostic on a relative import
 * above it asks for, its attached comment included.
 *
 * Only an absolute import moves, because a relative one could lose the import
 * that it resolves through. An import that is pinned to its line stays there.
 */
export function moveImportsUp(diagnosed: DiagnosedText, eol: LineEnding): DiagnosedText {
    const { text, diagnosticPositionsByPath } = diagnosed;
    if (diagnosticPositionsByPath.size === 0) {
        return diagnosed;
    }

    const document = readPlacementText(text);
    const { lines, imports } = document;
    const movable = rewritableImports(imports);
    const relativeImports = imports.filter((imp) => ImportFormatter.resolvesAgainstScopeAbove(imp.path));

    const moves: LineMove[] = [];
    for (const path of diagnosticPositionsByPath.keys()) {
        if (ImportFormatter.resolvesAgainstScopeAbove(path)) {
            continue;
        }
        const consumer = highestDiagnosed(relativeImports, path, diagnosticPositionsByPath);
        const provider = movable.find((imp) => imp.path === path);
        if (!consumer || !provider || imports.some((imp) => imp.path === path && imp.startLine <= consumer.endLine)) {
            continue;
        }
        moves.push({ start: attachedCommentStart(provider, document), endExclusive: provider.endLine + 1, target: attachedCommentStart(consumer, document) });
    }
    if (moves.length === 0) {
        return diagnosed;
    }

    const splices = moves.flatMap(({ start, endExclusive, target }) => [
        { start: target, endExclusive: target, newLines: lines.slice(start, endExclusive) },
        { start, endExclusive, newLines: [] },
    ]);
    const movedText = spliceLines(text, splices, eol);
    if (movedText === null) {
        return diagnosed;
    }

    const newLineOf = newLineNumbers(lines.length, moves);
    const movedPositions = [...diagnosticPositionsByPath].map(([path, positions]) => [path, positions.map(({ line, character }) => ({ line: newLineOf.get(line) ?? line, character }))] as const);
    return { text: movedText, diagnosticPositionsByPath: new Map(movedPositions) };
}

/** The line that each old line has after `moves`, so that a diagnostic still points at its import. */
function newLineNumbers(lineCount: number, moves: LineMove[]): Map<number, number> {
    const range = (start: number, endExclusive: number) => Array.from({ length: endExclusive - start }, (_, offset) => start + offset);
    const oldLines = range(0, lineCount).flatMap((line) => {
        const movedHere = moves.filter(({ target }) => target === line).flatMap(({ start, endExclusive }) => range(start, endExclusive));
        const isMovedAway = moves.some(({ start, endExclusive }) => line >= start && line < endExclusive);
        return isMovedAway ? movedHere : [...movedHere, line];
    });
    return new Map(oldLines.map((oldLine, newLine) => [oldLine, newLine]));
}
