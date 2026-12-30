/** Which of the extractor's routes produced a suggestion. */
export type ImportSuggestionSource = "error_message" | "inference";

/**
 * How far a suggestion can be trusted. Anything below "high" is labelled in
 * the quick-fix title when descriptions are on; it does not affect ordering.
 */
export type ImportConfidence = "high" | "medium" | "low";

/** One offered import, ready to be written into a document. */
export interface ImportSuggestion {
    importStatement: string;
    source: ImportSuggestionSource;
    confidence: ImportConfidence;
    description?: string;

    /** The path alone, or undefined where it could not be extracted from `importStatement`. */
    modulePath?: string;

    /** Set when `behavior.ambiguousImports` names this import for the identifier, which settles the choice between several. */
    isConfigured?: boolean;

    /** Set when several modules fit the one path in the compiler's text, or define the member that it is for. Only the user can choose then, whatever the settings say. */
    isOneOfSeveralOwners?: boolean;

    /** See ModuleImport.moduleChain. Absent for an import at the top of the file. */
    moduleChain?: string[];
}

/** An import that goes into the body of a module of the file, because the top of the file cannot reach what it names. */
export interface ModuleImport {
    importStatement: string;
    /** The modules of the file around the import, outermost name first. */
    moduleChain: string[];
}

/** One qualified name that can replace an identifier which several imported modules declare. */
export interface QualifiedNameSuggestion {
    identifier: string;
    /** The identifier behind its module's path, e.g. `(/Verse.org/SpatialMath:)vector3`. */
    qualifiedName: string;
    /** Whether `behavior.ambiguousImports` names this module for the identifier. */
    isConfigured: boolean;
}

/**
 * Where a diagnostic was reported: its range's 0-based start. A plain shape and not
 * a vscode.Position, so that the placement logic stays free of the vscode runtime.
 */
export interface DiagnosticPosition {
    readonly line: number;
    readonly character: number;
}

/** An identifier to replace with a qualified name, and where it stood when the replacement was offered. */
export interface QualifiedNameReplacement {
    readonly identifier: string;
    readonly qualifiedName: string;
    readonly position: DiagnosticPosition;
    /** The whole line at `position`, because a shifted document can have the same identifier there in other code. */
    readonly lineText: string;
}

/**
 * The start positions of the diagnostics that asked for each import, keyed on the
 * import's trimmed path. Another key gives no error, and its path is placed by the
 * written order alone.
 */
export type DiagnosticPositionsByPath = ReadonlyMap<string, readonly DiagnosticPosition[]>;

/**
 * The same positions keyed on the whole import statement. The type cannot tell it
 * from DiagnosticPositionsByPath, and the wrong one gives no error and no evidence.
 */
export type DiagnosticPositionsByStatement = ReadonlyMap<string, readonly DiagnosticPosition[]>;

/** What a set of compiler diagnostics asks to be imported, and where each was reported. */
export interface MissingImports {
    /** Deduplicated, in the order the diagnostics named them. */
    paths: string[];
    diagnosticPositionsByPath: DiagnosticPositionsByPath;
    /** The imports that must not go to the top of the file, not in `paths`. */
    moduleImports: ModuleImport[];
}
