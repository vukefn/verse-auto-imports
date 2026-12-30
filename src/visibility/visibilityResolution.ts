/**
 * Turns a visibility plan and the declarations of a project into the edits that
 * make the target public. Pure - no VS Code dependencies.
 */

import { DeclarationSpec } from "./definitionsContent";
import { ModuleDeclaration, SourceSpan } from "./moduleDeclarations";
import { VisibilitySegment } from "./ModuleVisibilityPlanner";

/** An explicit declaration found in the project, bound to the module it declares. */
export interface FoundDeclaration {
    /** Content-relative module path, slash-separated, e.g. "Gadgets/Tools". */
    path: string;

    /** Opaque file identifier, passed back on any edit against this declaration. */
    file: string;

    declaration: ModuleDeclaration;
}

/** One specifier rewrite. An empty span is an insertion at that offset. */
export interface SpecifierEdit {
    file: string;

    /** Content-relative path of the module being rewritten, for the report to the user. */
    path: string;

    span: SourceSpan;
    text: string;
}

/** A module whose existing declaration stops the request, and what about it stops it. */
export interface VisibilityConflict {
    /** Content-relative path of the module, for the report to the user. */
    path: string;

    /**
     * The declared visibility keyword alone, without the module list of `scoped`.
     * Absent only for a `repeat` whose module carries no specifier.
     */
    keyword?: string;

    /**
     * `widen`: the module itself has to become public. `nest`: a new part would go
     * inside it. `repeat`: the chain would declare it a second time, outside the
     * definitions file.
     */
    reason: "widen" | "nest" | "repeat";
}

/** Everything that has to happen for the target to become reachable. */
export interface ResolvedVisibility {
    /** Specifier rewrites against declarations that already exist. */
    edits: SpecifierEdit[];

    /**
     * The chain to write into the definitions file, outermost first, inside the
     * body of `anchor` or else at the Content root. Empty when there is nothing to
     * declare.
     */
    chain: DeclarationSpec[];

    /**
     * The deepest module on the target's path that the definitions file already
     * declares, whose body takes the chain. Absent when the chain stands alone or
     * is empty.
     */
    anchor?: FoundDeclaration;

    /** Modules that could not be made public, with what blocks each. */
    conflicts: VisibilityConflict[];
}

const PUBLIC_SPECIFIER = "<public>";

/**
 * The edits and the declaration chain that make the planned segments reachable.
 *
 * All parts of a module must carry the same specifier, so each part of a declared
 * module is rewritten. Three kinds of module are conflicts:
 *
 * - `widen` and `nest`: one that is neither `<public>` nor `<internal>`. The user
 * narrowed it on purpose, and the module list of `scoped` resolves only where it
 * was written.
 * - `repeat`: one that a user file declares and the chain would declare again. A
 * second explicit definition does not compile, whatever its specifier.
 *
 * A declaration in the definitions file is no repeat, because the chain nests
 * inside the deepest one, the `anchor`. A conflict does not empty the chain, so the
 * caller must refuse on `conflicts`.
 *
 * @param prefix Content-relative segments above the planned ones. They are
 * reachable, but the chain starts at the Content root and has to name them.
 * @param definitionsFile identifier of the definitions file, as
 * `FoundDeclaration.file` spells it.
 */
export function resolveVisibility(prefix: readonly string[], segments: readonly VisibilitySegment[], found: readonly FoundDeclaration[], definitionsFile?: string): ResolvedVisibility {
    const byPath = new Map<string, FoundDeclaration[]>();
    for (const entry of found) {
        const existing = byPath.get(entry.path);
        if (existing) {
            existing.push(entry);
        } else {
            byPath.set(entry.path, [entry]);
        }
    }

    const edits: SpecifierEdit[] = [];
    const chain: DeclarationSpec[] = [];
    const written: boolean[] = [];

    // Collected first, because whether one matters depends on the trim below.
    const blocked: { chainIndex: number; path: string; keyword: string; needsPublic: boolean }[] = [];

    // Every module with a declaration, collected for the same reason as `blocked`.
    const declared: { chainIndex: number; path: string; keyword?: string }[] = [];

    // The definitions-file declaration at each walk index, null where the module is
    // narrowed or has none there.
    const definitionsDeclarations: (FoundDeclaration | null)[] = [];

    // The prefix modules are never marked, but the chain nests through them and
    // their declarations count.
    const walk: VisibilitySegment[] = [...prefix.map((name) => ({ name, needsPublic: false })), ...segments];
    const pathSegments: string[] = [];

    for (const segment of walk) {
        pathSegments.push(segment.name);
        const modulePath = pathSegments.join("/");
        const declarations = byPath.get(modulePath) ?? [];

        if (declarations.length === 0) {
            definitionsDeclarations.push(null);
            chain.push({ name: segment.name, specifier: segment.needsPublic ? "public" : undefined });
            written.push(segment.needsPublic);
            continue;
        }

        const blocking = declarations.find((entry) => entry.declaration.visibility && entry.declaration.visibility.keyword !== "public" && entry.declaration.visibility.keyword !== "internal");

        if (blocking) {
            // A narrowed module is not extended, even in the definitions file.
            definitionsDeclarations.push(null);
            blocked.push({ chainIndex: chain.length, path: modulePath, keyword: blocking.declaration.visibility!.keyword, needsPublic: segment.needsPublic });
            // Without the blocking keyword, because `<scoped>` without its module
            // list does not compile.
            chain.push({ name: segment.name });
            written.push(false);
            continue;
        }

        // The last part, because the blocks that the writer appends come last.
        const inDefinitions = declarations.filter((entry) => entry.file === definitionsFile);
        definitionsDeclarations.push(inDefinitions.length > 0 ? inDefinitions[inDefinitions.length - 1] : null);

        if (segment.needsPublic) {
            for (const entry of declarations) {
                const { visibility, insertionPoint } = entry.declaration;
                if (visibility?.keyword === "public") {
                    continue;
                }
                edits.push({
                    file: entry.file,
                    path: modulePath,
                    span: visibility ? { start: visibility.start, end: visibility.end } : { start: insertionPoint, end: insertionPoint },
                    text: PUBLIC_SPECIFIER,
                });
            }
        }

        // What the files say now and not after the edits, because the user has to
        // find the declaration.
        const reportedDeclaration = declarations.find((entry) => entry.declaration.visibility) ?? declarations[0];
        declared.push({ chainIndex: chain.length, path: modulePath, keyword: reportedDeclaration.declaration.visibility?.keyword });

        // Never written: a declared module in the chain falls to the anchor's slice
        // or is a conflict.
        const declaredKeyword = segment.needsPublic ? "public" : reportedDeclaration.declaration.visibility?.keyword;
        chain.push({ name: segment.name, specifier: declaredKeyword });
        written.push(false);
    }

    // Below the last new declaration there is nothing to write.
    const deepestWritten = written.lastIndexOf(true);

    // The deepest module, contiguously from the root, that the definitions file
    // declares. Contiguous, because the chain starts directly inside its block.
    let anchorIndex = -1;
    while (anchorIndex + 1 < definitionsDeclarations.length && definitionsDeclarations[anchorIndex + 1] !== null) {
        anchorIndex++;
    }

    // A narrowed module blocks when it has to become public, or when the retained
    // chain nests through it.
    const conflicts: VisibilityConflict[] = blocked
        .filter((entry) => entry.needsPublic || entry.chainIndex <= deepestWritten)
        .map(({ path, keyword, needsPublic }) => ({ path, keyword, reason: needsPublic ? "widen" : "nest" }));

    // Only the part of the chain that is written can repeat a declaration.
    for (const entry of declared) {
        if (entry.chainIndex > anchorIndex && entry.chainIndex <= deepestWritten) {
            conflicts.push({ path: entry.path, keyword: entry.keyword, reason: "repeat" });
        }
    }

    const anchor = anchorIndex >= 0 && deepestWritten > anchorIndex ? definitionsDeclarations[anchorIndex]! : undefined;

    return {
        edits,
        chain: deepestWritten === -1 ? [] : chain.slice(anchorIndex + 1, deepestWritten + 1),
        ...(anchor ? { anchor } : {}),
        conflicts,
    };
}
