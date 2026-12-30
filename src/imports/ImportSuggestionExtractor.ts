import * as vscode from "vscode";
import { logger, settingsFor } from "../utils";
import { DiagnosticPosition, ImportSuggestion, MissingImports, ModuleImport, QualifiedNameSuggestion } from "../types";
import { ImportFormatter } from "./ImportFormatter";
import { MessageDocument, ResolvedImport, resolveSuggestedModule } from "./ModuleOwnerResolver";
import { SymbolLookup } from "./SymbolLookup";

// Each entry is documented by the compiler text it matches. classifyMessage decides
// the precedence between them.
const PATTERNS = {
    /** "Did you mean any of:\n<options>" */
    DID_YOU_MEAN_ANY: /Did you mean any of:\s*\n(.+)/s,
    /** "Did you forget to specify one of:\nusing { /Path }" */
    FORGET_ONE_OF: /Did you forget to specify one of:\s*\n((?:using \{[^}]+\}\s*\n?)+)/s,
    /** "Identifier X could be one of many types: (/Path1:)X, (/Path2:)X, or (/Path3:)X" */
    IDENTIFIER_MANY_TYPES: /Identifier (\w+) could be one of many types:\s*(.+)/,
    /** What separates the types in that list: " or " between two, ", " and ", or " among more. */
    TYPE_SEPARATOR: /,\s*(?:or\s+)?|\s+or\s+/,
    /** "Did you forget to specify using { /Path }" */
    FORGET_SINGLE: /Did you forget to specify using \{ (\/[^}]+) \}/,
    /** "Unknown identifier `x`. Did you forget to specify using { /Path }" */
    UNKNOWN_WITH_SUGGESTION: /Unknown identifier `[^`]+`.*Did you forget to specify using \{ (\/[^}]+) \}/s,
    /** "Unknown identifier `x`" */
    UNKNOWN_IDENTIFIER: /Unknown identifier `([^`]+)`/,
    /** "Unknown member `x` in `y`" */
    UNKNOWN_MEMBER: /Unknown member `([^`]+)`/,
    /** "Did you mean X" (single suggestion) */
    DID_YOU_MEAN_SINGLE: /Did you mean ([^`\n]+)/,
    /**
     * Joins same-package suggestions to external ones inside a single message. The
     * case of "did" is not certain, so both match.
     */
    MIXED_JOINER: / or [Dd]id you forget to specify /,
    /** Extracts path from "using { /Path }" */
    USING_PATH: /using \{ (\/[^}]+) \}/g,
    /** A type qualified by its module's path, "(/Path:)X" */
    QUALIFIED_TYPE: /^\((\/[^():]+):\)(\w+)$/,
} as const;

/**
 * A dotted chain of Verse identifiers, e.g. "Module.Submodule.Name". It checks a
 * candidate and not a compiler message.
 */
const QUALIFIED_NAME = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;

/**
 * The value of behavior.ambiguousImports without a registered setting, as in a
 * test. Keep it the same as the default in package.json.
 */
export const DEFAULT_AMBIGUOUS_IMPORTS: Record<string, string> = {};

/** A resolvable import extracted from a compiler message. */
interface ImportCandidate {
    path: string;
    description: string;
    /** The identifier behind `path` in the message. Set only for a path that is relative to the position of the error. */
    name?: string;
    /** The unknown member behind `path`. The compiler names only one module for it, also when several define it. */
    member?: string;
}

/** One type that an ambiguous identifier can refer to. */
interface QualifiedType {
    modulePath: string;
    qualifiedName: string;
}

/**
 * What one compiler message asks for. Auto-import, the quick fixes and Optimize
 * Imports all read this, so that the filters and the precedence exist one time.
 */
type DiagnosticClassification =
    | { kind: "ignored" }
    | { kind: "none" }
    | { kind: "multiOption"; candidates: ImportCandidate[] }
    | { kind: "singleImport"; candidate: ImportCandidate }
    | { kind: "ambiguousType"; identifier: string; types: QualifiedType[] }
    | { kind: "identifier"; identifier: string; inferred?: ImportCandidate };

/**
 * Turns Verse compiler messages into import suggestions, for both the quick-fix
 * menu and Optimize Imports.
 */
export class ImportSuggestionExtractor {
    constructor(private readonly formatter: ImportFormatter) {}

    /** Every path written as `using { /Path }` in the text. */
    private extractUsingPaths(text: string): string[] {
        const paths: string[] = [];
        const pattern = new RegExp(PATTERNS.USING_PATH.source, "g");
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(text)) !== null) {
            paths.push(match[1]);
        }
        return paths;
    }

    /**
     * The identifier and the types behind a "could be one of many types"
     * message, or null for any other message.
     *
     * An option that is not exactly a qualified form of the identifier is
     * dropped, because each one is offered as a replacement for it.
     */
    private parseAmbiguousType(errorMessage: string): { identifier: string; types: QualifiedType[] } | null {
        const match = errorMessage.match(PATTERNS.IDENTIFIER_MANY_TYPES);
        if (!match) {
            return null;
        }

        const [, identifier, list] = match;
        const types: QualifiedType[] = [];
        for (const option of list.trim().split(PATTERNS.TYPE_SEPARATOR)) {
            const type = option.match(PATTERNS.QUALIFIED_TYPE);
            if (type && type[2] === identifier) {
                types.push({ modulePath: type[1], qualifiedName: option });
            } else {
                logger.debug("ImportSuggestionExtractor", `Dropping type that does not qualify ${identifier}: ${option}`);
            }
        }
        return { identifier, types };
    }

    /**
     * The module path and the last segment of a dotted name, which is always the
     * identifier. Null when the name is no dotted chain.
     *
     * @param fullName e.g. "MyGame.UI.ClassName"
     */
    private splitModulePathAndClass(fullName: string): { modulePath: string; className: string } | null {
        // "Did you mean" captures raw sentence text, so prose and punctuation reach
        // this point ("to use Bar.Baz instead?").
        if (!QUALIFIED_NAME.test(fullName)) {
            logger.debug("ImportSuggestionExtractor", `Rejecting suggestion text that is not a dotted identifier chain: ${fullName}`);
            return null;
        }

        const lastDotIndex = fullName.lastIndexOf(".");
        if (lastDotIndex === -1) {
            return null;
        }
        return {
            modulePath: fullName.substring(0, lastDotIndex),
            className: fullName.substring(lastDotIndex + 1),
        };
    }

    /**
     * The importable candidates among a "Did you mean" option list, one option per
     * line. The other entries are dropped.
     */
    private candidatesFromOptionList(optionBlock: string): ImportCandidate[] {
        const options = optionBlock
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.length > 0);
        logger.debug("ImportSuggestionExtractor", `Parsing ${options.length} suggestion options: ${options.join(", ")}`);

        const candidates: ImportCandidate[] = [];
        for (const option of options) {
            if (option.startsWith("/")) {
                candidates.push({ path: option, description: `Import from ${option}` });
                continue;
            }
            const result = this.splitModulePathAndClass(option);
            if (result && result.modulePath) {
                candidates.push({ path: result.modulePath, description: `${result.className} from ${result.modulePath}`, name: result.className });
            } else {
                // A bare identifier, such as a local definition, has no module path
                // to import.
                logger.debug("ImportSuggestionExtractor", `Dropping non-importable multi-option entry: ${option}`);
            }
        }
        return candidates;
    }

    /**
     * The candidates of a message with both same-package and external `using`
     * suggestions, or null when it has only one kind. The two lists share a line,
     * so neither parses until they are split.
     */
    private parseMixedCandidates(errorMessage: string): ImportCandidate[] | null {
        const joiner = errorMessage.match(PATTERNS.MIXED_JOINER);
        if (!joiner || joiner.index === undefined) {
            return null;
        }

        const samePackageHalf = errorMessage.slice(0, joiner.index);
        const usingHalf = errorMessage.slice(joiner.index + joiner[0].length);

        const listed = samePackageHalf.match(PATTERNS.DID_YOU_MEAN_ANY) ?? samePackageHalf.match(PATTERNS.DID_YOU_MEAN_SINGLE);
        const candidates = listed ? this.candidatesFromOptionList(listed[1]) : [];

        // The joiner introduces "one of:" with a list, or a bare "using { /Path }".
        for (const path of this.extractUsingPaths(usingHalf)) {
            candidates.push({ path, description: `Import from ${path}` });
        }

        logger.debug("ImportSuggestionExtractor", `Found ${candidates.length} mixed same-package and using candidates: ${candidates.map((candidate) => candidate.path).join(", ")}`);
        return candidates;
    }

    /**
     * The importable candidates of a message that lists several, null when no
     * multi-option pattern matched, and [] when one matched but no option was
     * importable.
     *
     * The mixed pattern must come first, because such a message also matches the
     * same-package pattern, which drops all but the first candidate.
     */
    private parseMultiOptionCandidates(errorMessage: string): ImportCandidate[] | null {
        const mixed = this.parseMixedCandidates(errorMessage);
        if (mixed !== null) {
            return mixed;
        }

        const match1 = errorMessage.match(PATTERNS.DID_YOU_MEAN_ANY);
        if (match1) {
            return this.candidatesFromOptionList(match1[1]);
        }

        const match2 = errorMessage.match(PATTERNS.FORGET_ONE_OF);
        if (match2) {
            const options = this.extractUsingPaths(match2[1]);
            logger.debug("ImportSuggestionExtractor", `Found ${options.length} multi-options (pattern 2): ${options.join(", ")}`);
            return options.map((path) => ({ path, description: `Import from ${path}` }));
        }

        return null;
    }

    /**
     * The import candidate behind a "Did you mean Namespace.Component" suggestion,
     * or null when it carries no module path.
     */
    private inferFromDidYouMean(errorMessage: string): ImportCandidate | null {
        const didYouMeanMatch = errorMessage.match(PATTERNS.DID_YOU_MEAN_SINGLE);
        if (!didYouMeanMatch) {
            return null;
        }
        const fullName = didYouMeanMatch[1].trim();
        const result = this.splitModulePathAndClass(fullName);
        if (result && result.modulePath) {
            return { path: result.modulePath, description: `Inferred import for ${fullName}`, name: result.className };
        }
        return null;
    }

    /**
     * Classifies a compiler message into one category. The order is load-bearing: a
     * multi-option pattern comes before a single-option one, which would match its
     * messages too.
     */
    private classifyMessage(errorMessage: string): DiagnosticClassification {
        // Assignment hints are never import problems.
        if (errorMessage.includes("Did you mean to write 'set")) {
            logger.debug("ImportSuggestionExtractor", `Ignoring 'set' suggestion error`);
            return { kind: "ignored" };
        }

        // No import reaches a definition that only a later Fortnite version has.
        if (errorMessage.includes("exists but is only available at Fortnite version")) {
            logger.debug("ImportSuggestionExtractor", "Ignoring a definition of a later Fortnite version");
            return { kind: "ignored" };
        }

        if (
            !errorMessage.includes("using") &&
            !errorMessage.includes("Unknown identifier") &&
            !errorMessage.includes("Did you forget") &&
            !errorMessage.includes("Did you mean") &&
            !errorMessage.includes("could be one of many types")
        ) {
            return { kind: "none" };
        }

        // The compiler reports this only when every listed module is already
        // imported, so the paths in it must not reach the import patterns.
        const ambiguousType = this.parseAmbiguousType(errorMessage);
        if (ambiguousType) {
            return { kind: "ambiguousType", ...ambiguousType };
        }

        // One surviving candidate is unambiguous. An empty result falls through,
        // because the unknown identifier below can still resolve the message.
        const candidates = this.parseMultiOptionCandidates(errorMessage);
        if (candidates !== null) {
            if (candidates.length > 1) {
                return { kind: "multiOption", candidates };
            }
            if (candidates.length === 1) {
                return { kind: "singleImport", candidate: candidates[0] };
            }
        }

        const specificMatch = errorMessage.match(PATTERNS.UNKNOWN_WITH_SUGGESTION);
        if (specificMatch) {
            const identifierMatch = errorMessage.match(PATTERNS.UNKNOWN_IDENTIFIER);
            const name = identifierMatch ? identifierMatch[1] : specificMatch[1];
            return { kind: "singleImport", candidate: { path: specificMatch[1], description: `Import ${name} from ${specificMatch[1]}` } };
        }

        const forgetMatch = errorMessage.match(PATTERNS.FORGET_SINGLE);
        if (forgetMatch) {
            const member = errorMessage.match(PATTERNS.UNKNOWN_MEMBER)?.[1];
            return { kind: "singleImport", candidate: { path: forgetMatch[1], description: `Standard import for ${forgetMatch[1]}`, member } };
        }

        // The consumer decides how to resolve it: by the configured mapping or by
        // the inferred path.
        const unknownMatch = errorMessage.match(PATTERNS.UNKNOWN_IDENTIFIER);
        if (unknownMatch) {
            const inferred = this.inferFromDidYouMean(errorMessage);
            return { kind: "identifier", identifier: unknownMatch[1], inferred: inferred ?? undefined };
        }

        const inferred = this.inferFromDidYouMean(errorMessage);
        if (inferred) {
            return { kind: "singleImport", candidate: inferred };
        }

        return { kind: "none" };
    }

    private createImportSuggestion(importStatement: string, description: string): ImportSuggestion {
        const modulePath = this.formatter.extractPathFromImport(importStatement);
        return {
            importStatement,
            source: "error_message",
            confidence: "high",
            description,
            modulePath: modulePath || undefined,
        };
    }

    /**
     * The path `behavior.ambiguousImports` sets for an identifier, or undefined
     * when it sets none. Only an own property counts, because an identifier such as
     * `toString` also names an inherited method.
     */
    private configuredPathFor(identifier: string, config: vscode.WorkspaceConfiguration): string | undefined {
        const mappings = config.get<Record<string, unknown>>("behavior.ambiguousImports", DEFAULT_AMBIGUOUS_IMPORTS) ?? {};
        const path = Object.prototype.hasOwnProperty.call(mappings, identifier) ? mappings[identifier] : undefined;
        return typeof path === "string" && path.trim() !== "" ? path.trim() : undefined;
    }

    /** The one import that a message asks for, or undefined when it asks for none or lists several. */
    private unambiguousCandidate(classification: DiagnosticClassification): ImportCandidate | undefined {
        switch (classification.kind) {
            case "singleImport":
                return classification.candidate;

            case "identifier":
                return classification.inferred;

            case "multiOption":
                logger.debug("ImportSuggestionExtractor", `Skipping ambiguous diagnostic with ${classification.candidates.length} candidates`);
                return undefined;

            case "ambiguousType":
            case "ignored":
            case "none":
                return undefined;

            default: {
                const exhaustive: never = classification;
                return exhaustive;
            }
        }
    }

    /** The import paths the message itself states, without any inferred from a name. */
    private statedCandidates(classification: DiagnosticClassification): ImportCandidate[] {
        switch (classification.kind) {
            case "multiOption":
                return classification.candidates;
            case "singleImport":
                return [classification.candidate];
            default:
                return [];
        }
    }

    /**
     * Whether a configured path can resolve a name with these candidates, which
     * are every module that declares it. Without a match the mapping is stale. The
     * message does not list every module of a member, so without an answer from the
     * server nothing rules the mapping out.
     */
    private async canResolveTo(configuredPath: string, candidates: ImportCandidate[], symbols: SymbolLookup): Promise<boolean> {
        if (candidates.length === 0 || candidates.some(({ path }) => this.canName(path, configuredPath))) {
            return true;
        }
        const [{ member }] = candidates;
        if (member === undefined) {
            return false;
        }
        const owners = await symbols.extensionOwnersOf(member);
        return !owners?.length || owners.includes(configuredPath);
    }

    /**
     * Whether a path the compiler stated can name the configured module. A relative
     * one such as `Systems.Combat` names every module whose path ends with its
     * segments.
     */
    private canName(statedPath: string, configuredPath: string): boolean {
        if (statedPath === configuredPath) {
            return true;
        }
        const segments = (path: string) => path.replace(/\./g, "/");
        return !statedPath.startsWith("/") && segments(configuredPath).endsWith(`/${segments(statedPath)}`);
    }

    /** The imports behind a candidate, more than one when several modules fit its relative path or define its member. */
    private async resolveCandidate({ path, name, member }: ImportCandidate, errorMessage: string, document: MessageDocument | undefined, symbols: SymbolLookup): Promise<ResolvedImport[]> {
        if (member !== undefined) {
            const owners = (await symbols.extensionOwnersOf(member)) ?? [];
            return [...new Set([path, ...owners])].map((owner) => ({ path: owner }));
        }
        const resolved = name !== undefined && document ? await resolveSuggestedModule(name, path, errorMessage, document, symbols) : undefined;
        return resolved ?? [{ path }];
    }

    /** The suggestions behind the candidates, without two that make the same edit. */
    private async suggestCandidates(
        candidates: ImportCandidate[],
        errorMessage: string,
        document: MessageDocument | undefined,
        symbols: SymbolLookup,
        preferDotSyntax: boolean,
    ): Promise<ImportSuggestion[]> {
        const suggestions = await Promise.all(
            candidates.map(async (candidate) => {
                const resolved = await this.resolveCandidate(candidate, errorMessage, document, symbols);
                return resolved.map(({ path, moduleChain }): ImportSuggestion => {
                    const description = path === candidate.path ? candidate.description : `${candidate.name ?? candidate.member} from ${path}`;
                    return {
                        ...this.createImportSuggestion(this.formatter.formatImportStatement(path, preferDotSyntax), description),
                        ...(moduleChain && { moduleChain }),
                        ...(resolved.length > 1 && { isOneOfSeveralOwners: true }),
                    };
                });
            }),
        );

        const byEdit = new Map<string, ImportSuggestion>();
        for (const suggestion of suggestions.flat()) {
            const edit = `${suggestion.moduleChain?.join(".") ?? ""} ${suggestion.importStatement}`;
            byEdit.set(edit, byEdit.get(edit) ?? suggestion);
        }
        return [...byEdit.values()];
    }

    /**
     * Every import suggestion a single compiler message supports, for the user to
     * pick from.
     *
     * A configured mapping comes first, marked `isConfigured`, then the paths the
     * message states, then the path inferred from a "Did you mean". A mapping that
     * the message rules out is skipped. Empty for an identifier that several
     * imported modules declare, which extractQualifiedNameSuggestions answers.
     *
     * @param document The document the message was reported on. Without it a
     * relative path stays as the compiler wrote it, and the statement can have
     * another syntax than the one the fix writes.
     * @param symbols Pass one instance for all the messages of a pass.
     */
    async extractImportSuggestions(errorMessage: string, document?: MessageDocument, symbols = new SymbolLookup()): Promise<ImportSuggestion[]> {
        logger.debug("ImportSuggestionExtractor", `Extracting import suggestions from error: ${errorMessage}`);

        const config = settingsFor(document?.uri);
        const preferDotSyntax = config.get<string>("behavior.importSyntax", "curly") === "dot";

        const classification = this.classifyMessage(errorMessage);

        const statedCandidates = this.statedCandidates(classification);
        const unknownIdentifier = classification.kind === "ignored" ? undefined : errorMessage.match(PATTERNS.UNKNOWN_IDENTIFIER)?.[1];
        // Without a stated path no module adds the member, so no import can.
        const unknownName = unknownIdentifier ?? (statedCandidates.length > 0 ? errorMessage.match(PATTERNS.UNKNOWN_MEMBER)?.[1] : undefined);
        const configuredPath = unknownName === undefined ? undefined : this.configuredPathFor(unknownName, config);
        if (configuredPath !== undefined && (await this.canResolveTo(configuredPath, statedCandidates, symbols))) {
            const importStatement = this.formatter.formatImportStatement(configuredPath, preferDotSyntax);
            logger.debug("ImportSuggestionExtractor", `Using configured path for ${unknownName}: ${importStatement}`);
            const configured = this.createImportSuggestion(importStatement, `Configured import for ${unknownName}`);
            const others = statedCandidates.filter(({ path, member }) => path !== configuredPath || member !== undefined);
            const alternatives = await this.suggestCandidates(others, errorMessage, document, symbols, preferDotSyntax);
            return [{ ...configured, isConfigured: true }, ...alternatives.filter(({ modulePath }) => modulePath !== configuredPath)];
        }

        switch (classification.kind) {
            case "ignored":
            case "none":
            case "ambiguousType":
                logger.debug("ImportSuggestionExtractor", "No import suggestions found in error message");
                return [];

            case "multiOption":
                logger.debug("ImportSuggestionExtractor", `Found multi-option pattern with ${classification.candidates.length} options`);
                return this.suggestCandidates(classification.candidates, errorMessage, document, symbols, preferDotSyntax);

            case "singleImport":
                logger.debug("ImportSuggestionExtractor", `Found single import path: ${classification.candidate.path}`);
                return this.suggestCandidates([classification.candidate], errorMessage, document, symbols, preferDotSyntax);

            case "identifier":
                if (classification.inferred) {
                    logger.debug("ImportSuggestionExtractor", `Inferred import path: ${classification.inferred.path}`);
                    return this.suggestCandidates([classification.inferred], errorMessage, document, symbols, preferDotSyntax);
                }

                logger.debug("ImportSuggestionExtractor", "No import suggestions found in error message");
                return [];

            default: {
                const exhaustive: never = classification;
                return exhaustive;
            }
        }
    }

    /**
     * The qualified names that can replace an identifier which several imported
     * modules declare. Empty for every other message.
     *
     * @param resource The document the message was reported on.
     */
    extractQualifiedNameSuggestions(errorMessage: string, resource?: vscode.Uri): QualifiedNameSuggestion[] {
        const classification = this.classifyMessage(errorMessage);
        if (classification.kind !== "ambiguousType") {
            return [];
        }

        const { identifier, types } = classification;
        const configuredPath = this.configuredPathFor(identifier, settingsFor(resource));
        return types.map(({ modulePath, qualifiedName }) => ({ identifier, qualifiedName, isConfigured: modulePath === configuredPath }));
    }

    /**
     * The unambiguous import paths across a set of diagnostics, deduplicated, with
     * where each diagnostic was reported. Ambiguous messages are left out, because
     * they need a choice of the user.
     *
     * @param document The document the diagnostics were reported on. Without it a
     * relative path stays as the compiler wrote it.
     */
    async extractImportsFromDiagnostics(diagnostics: readonly vscode.Diagnostic[], document?: MessageDocument): Promise<MissingImports> {
        logger.debug("ImportSuggestionExtractor", `Extracting imports from ${diagnostics.length} diagnostics`);

        // The keys are the deduplicated paths in the order of the diagnostics. Two
        // diagnostics for one path are both evidence for its place, so their
        // positions are joined.
        const diagnosticPositionsByPath = new Map<string, DiagnosticPosition[]>();
        const moduleImports: ModuleImport[] = [];
        const config = settingsFor(document?.uri);
        const preferDotSyntax = config.get<string>("behavior.importSyntax", "curly") === "dot";
        const record = ({ path, moduleChain }: ResolvedImport, diagnostic: vscode.Diagnostic): void => {
            if (moduleChain) {
                moduleImports.push({ importStatement: this.formatter.formatImportStatement(path, preferDotSyntax), moduleChain });
                return;
            }
            const start = { line: diagnostic.range.start.line, character: diagnostic.range.start.character };
            diagnosticPositionsByPath.set(path, [...(diagnosticPositionsByPath.get(path) ?? []), start]);
        };

        const symbols = new SymbolLookup();
        const importsByDiagnostic = await Promise.all(
            diagnostics.map(async ({ message }) => {
                const candidate = this.unambiguousCandidate(this.classifyMessage(message));
                if (!candidate) {
                    return [];
                }
                const configuredPath = candidate.member === undefined ? undefined : this.configuredPathFor(candidate.member, config);
                if (configuredPath !== undefined && (await this.canResolveTo(configuredPath, [candidate], symbols))) {
                    return [{ path: configuredPath }];
                }
                return this.resolveCandidate(candidate, message, document, symbols);
            }),
        );
        importsByDiagnostic.forEach((resolved, index) => {
            if (resolved.length === 1) {
                logger.debug("ImportSuggestionExtractor", `Found path: ${resolved[0].path}`);
                record(resolved[0], diagnostics[index]);
            } else if (resolved.length > 1) {
                logger.debug("ImportSuggestionExtractor", `Skipping a name that ${resolved.length} modules define`);
            }
        });

        const paths = Array.from(diagnosticPositionsByPath.keys());
        logger.debug("ImportSuggestionExtractor", `Extracted ${paths.length} unique import paths from diagnostics`);
        return { paths, diagnosticPositionsByPath, moduleImports };
    }
}
