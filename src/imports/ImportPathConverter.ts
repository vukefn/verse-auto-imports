import * as vscode from "vscode";
import { logger } from "../utils";
import { ProjectPathHandler } from "../project";
import { askCompiler, CompilerAnswer, CompilerError, compilerErrors, delay, isCompilerAvailable } from "./compilerAnswers";
import { editFailureReason } from "./EditOutcome";
import { ImportFormatter } from "./ImportFormatter";
import { contentRelativeDirectory, definitionPathsIn, firstUnlexableSegment, isInProject, nameInPath, namesSameModule, pathSegments, referenceSegments, relativeReference } from "./importPaths";
import { ConvertibleImport, LINE_SPLIT, scanConvertibleImports } from "./ImportScanner";

/** A conversion resolved but not yet written, ready for applyConversion. */
export interface ImportConversionResult {
    originalImport: string;
    /** The statement to write in place of `originalImport`. Empty while `isAmbiguous`. */
    convertedImport: string;
    moduleName: string;
    /** Whether the user must confirm one of `possiblePaths` before anything can be written. */
    isAmbiguous: boolean;
    possiblePaths?: string[];
    /**
     * The line the conversion acts on, where the caller knows it. Statement text
     * is not unique in a document, so this is what keeps the edit on the line the
     * user chose rather than on the first line that reads the same.
     */
    line?: number;
}

/** An import that a conversion left as it was, and the sentence that tells the user why. */
export interface DeclinedConversion {
    originalImport: string;
    reason: string;
}

/** What a conversion of one or more imports came to. */
export interface ConversionReport {
    /** Resolved but not yet written when going absolute; written when going relative. */
    conversions: ImportConversionResult[];
    /** How many imports already had the wanted form. */
    unchanged: number;
    declined: DeclinedConversion[];
}

/** One import line as it is, without its indentation, and as it has to become. */
interface LineReplacement {
    from: string;
    to: string;
    line?: number;
}

/** An import whose module name the compiler is asked about. */
interface AskedImport {
    statement: string;
    line?: number;
    /** Another text of the same line, to ask at the column where that one has its name. */
    nameColumnOf?: string;
}

/** Epic's modules, which live outside every project. */
const EPIC_ROOTS = ["Fortnite.com", "UnrealEngine.com", "Verse.org"];

/** The compiler's codes for the errors that a conversion reads. */
const ERROR_AMBIGUOUS = "3588";
const ERROR_NOT_A_MODULE = "3614";
/** The module is not visible from here. Its path is right all the same. */
const ERROR_INACCESSIBLE = "3593";

/** How long a relative import may stay in place without an answer of a new compile. */
const RELATIVE_CHECK_TIMEOUT_MS = 30_000;

/** How long an import may stay unanswered in a document that the server already compiled. */
const ABSOLUTE_LOOKUP_TIMEOUT_MS = 3_000;

/** The same for a document that it may not have compiled yet, as after the start of VS Code. */
const FIRST_COMPILE_TIMEOUT_MS = 30_000;

/** Longer than the server takes to start on a changed document. */
const SECOND_LOOK_DELAY_MS = 1_500;

const NO_ANSWER = "The Verse language server gave no answer for this import. Fix any syntax errors in the file, then try again.";

/**
 * Converts a `using` between the absolute Verse path of a module and the
 * relative reference to it, with the compiler's answers as the only evidence
 * of which module a name means.
 *
 * Going absolute asks first and writes later. Going relative has to write
 * first, because the compiler answers only for text that is in the document.
 */
export class ImportPathConverter {
    private readonly formatter = new ImportFormatter();

    /** The documents that hold relative imports which the compiler has not confirmed yet. */
    private readonly unconfirmed = new Set<string>();

    /** The last conversion of each document, for the next one to wait on. */
    private readonly lastConversions = new Map<string, Promise<unknown>>();

    constructor(private readonly projectPathHandler: ProjectPathHandler) {}

    /** Whether Epic's Verse extension is there to ask. No conversion works without it. */
    isAvailable(): boolean {
        return isCompilerAvailable();
    }

    /**
     * Whether a document holds relative imports that can still be put back. The
     * compiler's errors are then about text that the user never chose.
     */
    isChecking(uri: vscode.Uri): boolean {
        return this.unconfirmed.has(uri.toString());
    }

    /** Runs the conversions of one document one after another, because each one reads what the others write. */
    private async inTurn(document: vscode.TextDocument, convert: () => Promise<ConversionReport>): Promise<ConversionReport> {
        const key = document.uri.toString();
        const conversion = (this.lastConversions.get(key) ?? Promise.resolve()).then(convert);
        const settled = conversion.catch(() => undefined);
        this.lastConversions.set(key, settled);
        try {
            return await conversion;
        } finally {
            if (this.lastConversions.get(key) === settled) this.lastConversions.delete(key);
        }
    }

    private extractPathFromImport(importStatement: string): string {
        return this.formatter.extractPathFromImport(importStatement) ?? "";
    }

    /** Whether an import already names an absolute path: a leading "/", or an Epic account somewhere in it. */
    isFullPathImport(importStatement: string): boolean {
        const path = this.extractPathFromImport(importStatement);
        return path.startsWith("/") || path.includes("@fortnite.com");
    }

    /**
     * Whether an import comes from Fortnite.com, UnrealEngine.com or Verse.org,
     * which have no relative form to convert to.
     *
     * The three are fixed here, unlike the digest prefixes ImportFormatter
     * reads from `behavior.digestImportPrefixes`: a prefix the user adds is a
     * grouping preference, not a claim that a module lives outside the project.
     */
    isBuiltinModule(importStatement: string): boolean {
        const path = this.extractPathFromImport(importStatement);
        return path.startsWith("/") && EPIC_ROOTS.includes(pathSegments(path)[0]);
    }

    /**
     * The module name to put in front of a user, or null when the statement
     * names nothing: the last segment of an absolute path, and the whole of a
     * relative reference, which names the module more precisely.
     */
    extractModuleName(importStatement: string): string | null {
        const path = this.extractPathFromImport(importStatement);
        if (!path.startsWith("/")) return path || null;
        return nameInPath(path).split("@")[0] || null;
    }

    /**
     * Finds the absolute form of relative imports, and writes nothing.
     *
     * A name that the compiler calls ambiguous comes back `isAmbiguous`, with
     * the modules it could be in `possiblePaths`. So does one that resolves to a
     * module of another name.
     *
     * @param imports The imports to convert; every one of the document when omitted.
     */
    async convertToFullPath(document: vscode.TextDocument, imports?: readonly ConvertibleImport[]): Promise<ConversionReport> {
        return this.inTurn(document, () => this.findFullPaths(document, imports ?? scanConvertibleImports(linesOf(document))));
    }

    private async findFullPaths(document: vscode.TextDocument, imports: readonly ConvertibleImport[]): Promise<ConversionReport> {
        const relative = imports.filter(({ statement }) => !this.isFullPathImport(statement));
        const report: ConversionReport = { conversions: [], unchanged: imports.length - relative.length, declined: [] };
        if (relative.length === 0) return report;

        const positions = () => this.positionsOf(document, relative);
        // A name that reaches nothing has an error, so silence without any error
        // means that the server is still starting.
        const timeoutMs = () => (compilerErrors(document.uri).length > 0 ? ABSOLUTE_LOOKUP_TIMEOUT_MS : FIRST_COMPILE_TIMEOUT_MS);
        const ask = () => askCompiler(document, positions, (all) => all.every(isDecided), timeoutMs);
        let { answers } = await ask();

        // The text can be newer than the compile, and the answer is then the one
        // for another name. An alias gives another name too. A second look cannot
        // always tell them apart, so the user has to confirm what is left.
        const isOtherName = ({ path }: CompilerAnswer, i: number) => path !== null && !this.endsInReference(path, relative[i].statement);
        if (answers.some(isOtherName)) {
            await delay(SECOND_LOOK_DELAY_MS);
            ({ answers } = await ask());
        }

        relative.forEach(({ statement: originalImport, line }, i) => {
            const outcome = this.absoluteForm(originalImport, answers[i]);
            if ("reason" in outcome) {
                logger.debug("ImportPathConverter", `Not converted: ${originalImport}: ${outcome.reason}`);
                report.declined.push({ originalImport, reason: outcome.reason });
                return;
            }
            const { paths } = outcome;
            const isAmbiguous = outcome.isAmbiguous || isOtherName(answers[i], i);
            report.conversions.push({
                originalImport,
                convertedImport: isAmbiguous ? "" : this.restate(originalImport, paths[0]),
                moduleName: this.lastSegmentOf(originalImport),
                isAmbiguous,
                possiblePaths: isAmbiguous ? paths : undefined,
                line,
            });
        });
        return report;
    }

    /** Whether the last segments of an absolute path are the ones that a relative import names. */
    private endsInReference(path: string, importStatement: string): boolean {
        const names = referenceSegments(this.extractPathFromImport(importStatement)).map(({ text }) => text);
        const tail = pathSegments(path).slice(-names.length);
        return names.length === tail.length && names.every((name, i) => name === tail[i]);
    }

    /**
     * The paths a relative import can mean, or why there is none to write. One
     * path can still be ambiguous, when no `using` can write the other ones.
     */
    private absoluteForm(importStatement: string, { path, errors }: CompilerAnswer): { paths: string[]; isAmbiguous: boolean } | { reason: string } {
        const notAModule = errors.find(({ code }) => code === ERROR_NOT_A_MODULE);
        const ambiguous = errors.find(({ code }) => code === ERROR_AMBIGUOUS);

        let paths: string[];
        if (ambiguous) {
            // The compiler goes on with one of the meanings, and says when that
            // one is not a module.
            paths = this.pathsOfAmbiguousImport(importStatement, ambiguous).filter((candidate) => !(notAModule && candidate === path));
        } else if (notAModule) {
            return { reason: compilerSays(notAModule) };
        } else {
            paths = path === null ? [] : [path];
        }

        if (paths.length === 0) {
            const error = errors.find(isBlocking);
            return { reason: error ? compilerSays(error) : NO_ANSWER };
        }

        const writable = paths.filter((candidate) => firstUnlexableSegment(candidate) === null);
        return writable.length > 0 ? { paths: writable, isAmbiguous: paths.length > 1 } : { reason: `'${firstUnlexableSegment(paths[0])}' cannot appear in a Verse path.` };
    }

    /** The modules an ambiguous import could name: each meaning of the ambiguous segment, with the segments after it. */
    private pathsOfAmbiguousImport(importStatement: string, error: CompilerError): string[] {
        const meanings = definitionPathsIn(error.message);
        const segments = referenceSegments(this.extractPathFromImport(importStatement)).map(({ text }) => text);
        const ambiguousIndex = segments.findIndex((segment) => meanings.some((meaning) => nameInPath(meaning) === segment));
        return ambiguousIndex < 0 ? [] : meanings.map((meaning) => [meaning, ...segments.slice(ambiguousIndex + 1)].join("/"));
    }

    /**
     * Writes the relative form of absolute imports, and puts back each one that
     * the compiler reads as another module or reports an error on.
     *
     * Epic's own modules have no relative form, and count as nothing at all.
     *
     * @param imports The imports to convert; every one of the document when omitted.
     */
    async convertToRelativePath(document: vscode.TextDocument, imports?: readonly ConvertibleImport[]): Promise<ConversionReport> {
        return this.inTurn(document, () => this.tryRelativePaths(document, imports ?? scanConvertibleImports(linesOf(document))));
    }

    private async tryRelativePaths(document: vscode.TextDocument, imports: readonly ConvertibleImport[]): Promise<ConversionReport> {
        const absolute = imports.filter(({ statement }) => this.isFullPathImport(statement));
        const report: ConversionReport = { conversions: [], unchanged: imports.length - absolute.length, declined: [] };
        const targets = absolute.filter(({ statement }) => !this.isBuiltinModule(statement));
        if (targets.length === 0) return report;

        const decline = (originalImport: string, reason: string) => {
            logger.debug("ImportPathConverter", `Not converted: ${originalImport}: ${reason}`);
            report.declined.push({ originalImport, reason });
        };

        const projectVersePath = await this.projectPathHandler.getProjectVersePath(document.uri);
        const scopePath = projectVersePath && (await this.enclosingModulePath(document.uri, projectVersePath));
        if (!projectVersePath || !scopePath) {
            const reason = projectVersePath ? "This file is not in the project's Content folder." : "No .uefnproject file was found for this file.";
            targets.forEach(({ statement }) => decline(statement, reason));
            return report;
        }

        const existingErrors = compilerErrors(document.uri);
        const candidates: ImportConversionResult[] = [];
        for (const { statement, line } of targets) {
            const path = this.extractPathFromImport(statement);
            const reference = isInProject(path, projectVersePath) ? relativeReference(path, scopePath, projectVersePath) : null;
            const error = existingErrors.find((candidate) => candidate.line === line && isBlocking(candidate));
            if (reference === null) {
                decline(statement, "Only modules inside this project have a relative path.");
            } else if (error) {
                // An error that is there already would read as one of the relative form.
                decline(statement, compilerSays(error));
            } else {
                candidates.push({
                    originalImport: statement,
                    convertedImport: this.restate(statement, reference),
                    moduleName: this.lastSegmentOf(statement),
                    isAmbiguous: false,
                    line,
                });
            }
        }

        this.unconfirmed.add(document.uri.toString());
        try {
            report.conversions = await this.writeConfirmed(document, candidates, projectVersePath, decline);
        } finally {
            this.unconfirmed.delete(document.uri.toString());
        }
        return report;
    }

    /** Writes relative imports, puts back the wrong ones with a call to `decline`, and returns the ones that stay. */
    private async writeConfirmed(
        document: vscode.TextDocument,
        candidates: readonly ImportConversionResult[],
        projectVersePath: string,
        decline: (originalImport: string, reason: string) => void,
    ): Promise<ImportConversionResult[]> {
        const replacements = candidates.map(toLineReplacement);
        const written = await this.write(document, replacements);
        let pending = candidates.filter((_, i) => written.includes(replacements[i]));
        candidates.filter((candidate) => !pending.includes(candidate)).forEach(({ originalImport }) => decline(originalImport, editFailureReason("rejected")));

        // One import is put back for each compile, the first wrong one: an import
        // decides what the names below it mean, so those have to be read again.
        // The last round only waits until the server has read the restored text.
        let restored: ImportConversionResult | undefined;
        while (pending.length > 0 || restored) {
            const asked: AskedImport[] = pending.map((conversion) => ({ statement: toLineReplacement(conversion).to, line: conversion.line }));
            if (restored) asked.push({ statement: restored.originalImport, line: restored.line, nameColumnOf: toLineReplacement(restored).to });
            const { answers, complete } = await askCompiler(
                document,
                () => this.positionsOf(document, asked),
                // An absolute path never gets an answer. So the restored line,
                // asked where its relative name stood, shows whether the server
                // has read the text without it.
                (all) => all.slice(0, pending.length).every(isDecided) && all.slice(pending.length).every((answer) => !isDecided(answer)),
                () => RELATIVE_CHECK_TIMEOUT_MS,
            );

            const faults = pending.map((conversion, i) => (complete ? this.relativeFormFault(conversion, answers[i], projectVersePath) : NO_ANSWER));
            const firstWrong = faults.findIndex((fault) => fault !== null);
            if (firstWrong === -1) break;

            // Without an answer to each import, the ones that have one are read
            // again after the others are gone. When all have one, it is an old one.
            const unanswered = pending.filter((_, i) => !isDecided(answers[i]));
            const wrong = complete ? [pending[firstWrong]] : unanswered.length > 0 ? unanswered : pending;
            const reversals = wrong.map((conversion) => ({ from: toLineReplacement(conversion).to, to: conversion.originalImport, line: conversion.line }));
            const putBack = await this.write(document, reversals);
            wrong.forEach((conversion, i) => {
                const fault = faults[pending.indexOf(conversion)]!;
                decline(conversion.originalImport, putBack.includes(reversals[i]) ? fault : `${fault} The absolute path could not be put back, because the document changed.`);
            });
            pending = pending.filter((conversion) => !wrong.includes(conversion));
            restored = wrong[0];
        }

        return pending;
    }

    /** What is wrong with a relative import that is in the document, or null when it names the module it came from. */
    private relativeFormFault({ originalImport, convertedImport }: ImportConversionResult, { path, errors }: CompilerAnswer, projectVersePath: string): string | null {
        const reference = this.extractPathFromImport(convertedImport);
        const fullPath = this.extractPathFromImport(originalImport);
        const isSameModule = (candidate: string) => namesSameModule(candidate, fullPath, projectVersePath);

        const ambiguous = errors.find(({ code }) => code === ERROR_AMBIGUOUS);
        if (ambiguous) {
            const otherIndex = this.pathsOfAmbiguousImport(convertedImport, ambiguous).findIndex((candidate) => !isSameModule(candidate));
            const other = definitionPathsIn(ambiguous.message)[otherIndex];
            return other ? `'${nameInPath(other)}' is ambiguous here. It could also mean ${other}.` : `'${reference}' is ambiguous here.`;
        }

        const error = errors.find(isBlocking);
        if (error) return compilerSays(error);
        return path !== null && isSameModule(path) ? null : `'${reference}' means ${path} here.`;
    }

    /**
     * The absolute Verse path of the folder module a file sits in, or null when
     * the file is not under a Content root this project addresses.
     */
    private async enclosingModulePath(documentUri: vscode.Uri, projectVersePath: string): Promise<string | null> {
        const workspaceFolder = vscode.workspace.getWorkspaceFolder(documentUri);
        if (!workspaceFolder) return null;

        const directory = contentRelativeDirectory(workspaceFolder.uri.fsPath, documentUri.fsPath, await this.projectPathHandler.getRootPluginName(documentUri));
        if (directory === null) return null;
        return directory ? `${projectVersePath}/${directory}` : projectVersePath;
    }

    /** `importStatement` with another path, in the style the author wrote. */
    private restate(importStatement: string, path: string): string {
        // Without the comment, whose text can hold a brace.
        const usesDotSyntax = !ImportFormatter.stripTrailingComment(importStatement).includes("{");
        return this.formatter.formatImportStatement(path, usesDotSyntax);
    }

    /** The last segment of the path an import names, which is the name of the module itself. */
    private lastSegmentOf(importStatement: string): string {
        const path = this.extractPathFromImport(importStatement);
        return path.startsWith("/") ? nameInPath(path) : (referenceSegments(path).slice(-1)[0]?.text ?? "");
    }

    /** Where the module name of each import stands, which is the segment that the compiler has to be asked about. */
    private positionsOf(document: vscode.TextDocument, imports: readonly AskedImport[]): (vscode.Position | undefined)[] {
        const lines = linesOf(document);
        return imports.map(({ statement, line: recordedLine, nameColumnOf = statement }) => {
            const line = findImportLine(lines, statement, recordedLine);
            return line === -1 ? undefined : new vscode.Position(line, lines[line].search(/\S/) + this.nameColumn(nameColumnOf));
        });
    }

    private nameColumn(statement: string): number {
        const path = this.extractPathFromImport(statement);
        const nameOffset = path.startsWith("/") ? path.length - this.lastSegmentOf(statement).length : (referenceSegments(path).slice(-1)[0]?.offset ?? 0);
        return statement.indexOf(path, "using".length) + nameOffset;
    }

    /**
     * Writes a conversion over the line it came from, keeping that line's
     * indentation and trailing comment. False when the line is no longer
     * findable, the edit is refused, or an ambiguous conversion has no
     * `selectedPath`.
     */
    async applyConversion(document: vscode.TextDocument, conversion: ImportConversionResult, selectedPath?: string): Promise<boolean> {
        const convertedImport = conversion.isAmbiguous ? selectedPath && this.restate(conversion.originalImport, selectedPath) : conversion.convertedImport;
        if (!convertedImport) {
            logger.debug("ImportPathConverter", `No path was picked for: ${conversion.originalImport}`);
            return false;
        }
        return (await this.write(document, [toLineReplacement({ ...conversion, convertedImport })])).length === 1;
    }

    /** Writes the replacements as one edit, keeping each line's indentation, and returns those that are now in the document. */
    private async write(document: vscode.TextDocument, replacements: readonly LineReplacement[]): Promise<LineReplacement[]> {
        const lines = linesOf(document);
        const edit = new vscode.WorkspaceEdit();
        const written = replacements.filter(({ from, to, line: recordedLine }) => {
            const line = findImportLine(lines, from, recordedLine);
            if (line === -1) {
                logger.debug("ImportPathConverter", `Could not find import line: ${from}`);
                return false;
            }
            const indent = /^\s*/.exec(lines[line])![0];
            edit.replace(document.uri, new vscode.Range(new vscode.Position(line, 0), new vscode.Position(line, lines[line].length)), indent + to);
            return true;
        });
        if (written.length === 0) return [];

        try {
            if (await vscode.workspace.applyEdit(edit)) {
                written.forEach(({ from, to }) => logger.debug("ImportPathConverter", `Wrote: ${from} -> ${to}`));
                return written;
            }
            logger.debug("ImportPathConverter", "The document refused the edit");
        } catch (error) {
            logger.debug("ImportPathConverter", `Error applying conversion: ${error}`);
        }
        return [];
    }
}

/** The line a conversion writes. The statement is rebuilt from its path, so the comment after it is added again. */
function toLineReplacement({ originalImport, convertedImport, line }: ImportConversionResult): LineReplacement {
    const comment = ImportFormatter.extractTrailingComment(originalImport);
    return { from: originalImport, to: comment ? `${convertedImport} ${comment}` : convertedImport, line };
}

/** Whether an error says that an import does not reach its module. */
function isBlocking({ code }: CompilerError): boolean {
    return code !== ERROR_INACCESSIBLE;
}

/** Whether the compiler has said anything about an import. */
function isDecided({ path, errors }: CompilerAnswer): boolean {
    return path !== null || errors.some(isBlocking);
}

function compilerSays({ message }: CompilerError): string {
    return `Verse compiler: ${message.split("\n")[0]}`;
}

function linesOf(document: vscode.TextDocument): string[] {
    return document.getText().split(LINE_SPLIT);
}

/**
 * The line that holds an import statement, or -1.
 *
 * The recorded line wins, because the same `using` can stand above it, also in
 * a comment. The search is for a line that moved while the conversion ran, and
 * finds only lines that a CodeLens can stand on.
 */
function findImportLine(lines: string[], importStatement: string, recordedLine?: number): number {
    const statement = importStatement.trim();
    if (recordedLine !== undefined && lines[recordedLine]?.trim() === statement) return recordedLine;
    return scanConvertibleImports(lines).find((candidate) => candidate.statement === statement)?.line ?? -1;
}
