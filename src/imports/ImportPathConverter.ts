import * as path from "path";
import * as vscode from "vscode";
import { logger } from "../utils";
import { ProjectPathHandler } from "../project";
import { askCompiler, CompilerAnswer, CompilerError, compilerErrors, isCompilerAvailable } from "./compilerAnswers";
import { CompileTracker } from "./CompileTracker";
import { editFailureReason } from "./EditOutcome";
import { ImportFormatter } from "./ImportFormatter";
import { contentRelativeDirectory, definitionPathsIn, firstUnlexableSegment, nameInPath, pathSegments, referenceSegments } from "./importPaths";
import { ConvertibleImport, LINE_SPLIT, scanConvertibleImports, scanModuleAliases } from "./ImportScanner";
import { LineTracker } from "./LineTracker";
import { ProjectRoot, relativeForm } from "./relativeForm";
import { ServerFiles } from "./ServerFiles";
import { SymbolLookup } from "./SymbolLookup";

/** A conversion resolved but not yet written, ready for applyConversion. */
export interface ImportConversionResult {
    originalImport: string;
    /** The statement to write in place of `originalImport`. Empty while `isAmbiguous`. */
    convertedImport: string;
    moduleName: string;
    /** Whether the user must confirm one of `possiblePaths` before anything can be written. */
    isAmbiguous: boolean;
    possiblePaths?: string[];
    /** Whether the server can have answered from the files before a change. */
    canBeOutdated?: boolean;
    /**
     * The line the conversion acts on, where the caller knows it, as it was when
     * the turn began. Statement text is not unique in a document, so this is what
     * keeps the edit on the line the user chose, also after that line moved.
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

/** Epic's modules, which live outside every project. */
const EPIC_ROOTS = ["Fortnite.com", "UnrealEngine.com", "Verse.org"];

/** The compiler's codes for the errors that a conversion reads. */
const ERROR_AMBIGUOUS = "3588";
const ERROR_NOT_A_MODULE = "3614";
/** The module is not visible from here. Its path is right all the same. */
const ERROR_INACCESSIBLE = "3593";

/** How long an import may stay unanswered in a document that the server already compiled. */
const ABSOLUTE_LOOKUP_TIMEOUT_MS = 3_000;

/** The same for a document that it may not have compiled yet, as after the start of VS Code. */
const FIRST_COMPILE_TIMEOUT_MS = 30_000;

/** How long an answer that can be one of an older compile may take to become another one. */
const SECOND_LOOK_TIMEOUT_MS = 3_000;

/** How long a conversion waits for the compile of the last change. After it, the user has to confirm an absolute path, and an import does not become relative. */
const COMPILE_TIMEOUT_MS = 10_000;

/** How long a conversion to relative waits for a server that is silent, as it is while it compiles the last edit. */
const RELATIVE_LOOKUP_LIMIT_MS = 10_000;

const NO_ANSWER = "The Verse language server gave no answer for this import. Fix any syntax errors in the file, then try again.";
const FILE_CHANGED = "A Verse file changed during the conversion. Try again.";
const FILES_NOT_READ = "Verse files changed on disk, and the Verse language server has not loaded the changes. Reload the window, then try again.";

/**
 * Converts a `using` between the absolute Verse path of a module and the
 * relative reference to it, with the compiler's answers as the only evidence
 * of which module a name means. Nothing is written before the answers are in.
 */
export class ImportPathConverter implements vscode.Disposable {
    private readonly formatter = new ImportFormatter();

    /** The last turn of each document, for the next one to wait on. */
    private readonly lastTurns = new Map<string, Promise<unknown>>();

    /** Where the lines of each document went during its turn. */
    private readonly lineTrackers = new Map<string, LineTracker>();

    /** Sees every edit from the start of the extension, because a conversion can come right after one. */
    private readonly compileTracker = new CompileTracker();
    private readonly serverFiles = new ServerFiles();

    constructor(private readonly projectPathHandler: ProjectPathHandler) {}

    dispose(): void {
        this.compileTracker.dispose();
        this.serverFiles.dispose();
    }

    /** Whether Epic's Verse extension is there to ask. No conversion works without it. */
    isAvailable(): boolean {
        return isCompilerAvailable();
    }

    /**
     * Runs `work` when the earlier turns of the document are over. One turn holds
     * one conversion with all its edits, because the next conversion reads what
     * this one writes. A turn inside a turn of the same document never starts.
     */
    async inTurn<T>(document: vscode.TextDocument, work: () => Promise<T>): Promise<T> {
        const key = document.uri.toString();
        const tracker = new LineTracker(document.uri);
        const turn = (this.lastTurns.get(key) ?? Promise.resolve()).then(() => {
            this.lineTrackers.set(key, tracker);
            return work();
        });
        const settled = turn.catch(() => undefined);
        this.lastTurns.set(key, settled);
        try {
            return await turn;
        } finally {
            tracker.dispose();
            if (this.lineTrackers.get(key) === tracker) this.lineTrackers.delete(key);
            if (this.lastTurns.get(key) === settled) this.lastTurns.delete(key);
        }
    }

    /** Every import of the document that can be converted, on the lines that count from now on. */
    private scan(document: vscode.TextDocument): ConvertibleImport[] {
        this.lineTrackers.get(document.uri.toString())?.restart();
        return scanConvertibleImports(linesOf(document));
    }

    /**
     * The line that holds an import statement now, or -1. With a recorded line,
     * only that line counts, wherever it went: another line with the same text
     * is another import. Without one, it is the first line that a CodeLens can
     * stand on.
     */
    private lineOf(document: vscode.TextDocument, importStatement: string, recordedLine?: number): number {
        const statement = importStatement.trim();
        const lines = linesOf(document);
        if (recordedLine === undefined) return scanConvertibleImports(lines).find((candidate) => candidate.statement === statement)?.line ?? -1;

        const tracker = this.lineTrackers.get(document.uri.toString());
        const line = tracker ? tracker.lineNow(recordedLine) : recordedLine;
        return line !== undefined && lines[line]?.trim() === statement ? line : -1;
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
     * Finds the absolute form of relative imports, and writes nothing. Call it
     * in a turn, together with the `applyConversion` calls for its result.
     *
     * A name that the compiler calls ambiguous comes back `isAmbiguous`, with
     * the modules it could be in `possiblePaths`. So does one that resolves to a
     * module of another name, and each one when the server has not shown in time
     * that it compiled the last change, or has not read the files on the disk.
     *
     * @param imports The imports to convert; every one of the document when omitted.
     */
    async convertToFullPath(document: vscode.TextDocument, imports?: readonly ConvertibleImport[]): Promise<ConversionReport> {
        imports ??= this.scan(document);
        const relative = imports.filter(({ statement }) => !this.isFullPathImport(statement));
        const report: ConversionReport = { conversions: [], unchanged: imports.length - relative.length, declined: [] };
        if (relative.length === 0) return report;

        const wasCurrent = await this.compileTracker.whenCurrent(COMPILE_TIMEOUT_MS);
        const { changeCount } = this.compileTracker;

        const positions = () => this.positionsOf(document, relative);
        // A name that reaches nothing has an error, so silence without any error
        // means that the server is still starting.
        let hasCompiled = false;
        const timeoutMs = () => {
            hasCompiled ||= compilerErrors(document.uri).length > 0;
            return hasCompiled ? ABSOLUTE_LOOKUP_TIMEOUT_MS : FIRST_COMPILE_TIMEOUT_MS;
        };
        const isGone = ({ statement, line }: ConvertibleImport) => this.lineOf(document, statement, line) === -1;
        let answers = await askCompiler(document, positions, (all) => all.every((answer, i) => isDecided(answer) || isGone(relative[i])), timeoutMs);

        // The text can be newer than the compile, and a path or an error is then
        // the one for the text before it. An alias gives another name too. A
        // second look cannot always tell them apart, so the user has to confirm
        // the other name that is left.
        const isOtherName = ({ path }: CompilerAnswer, i: number) => path !== null && !this.endsInReference(path, relative[i].statement);
        const canBeOld = (answer: CompilerAnswer, i: number) => !isGone(relative[i]) && (isOtherName(answer, i) || "reason" in this.absoluteForm(relative[i].statement, answer));
        if (answers.some((answer, i) => isDecided(answer) && canBeOld(answer, i))) {
            const second = await askCompiler(
                document,
                positions,
                (all) => !all.some(canBeOld),
                () => SECOND_LOOK_TIMEOUT_MS,
            );
            // An import that lost its answer meanwhile keeps the one it had.
            answers = second.map((answer, i) => (isDecided(answer) ? answer : answers[i]));
        }

        // The files first, because a change can come while they are listed.
        const canBeOutdated = !(await this.serverFiles.areRead()) || !wasCurrent || !this.compileTracker.isCurrent() || this.compileTracker.changeCount !== changeCount;
        relative.forEach((relativeImport, i) => {
            const { statement: originalImport, line } = relativeImport;
            const outcome = isGone(relativeImport) ? { reason: editFailureReason("rejected") } : this.absoluteForm(originalImport, answers[i]);
            if ("reason" in outcome) {
                logger.debug("ImportPathConverter", `Not converted: ${originalImport}: ${outcome.reason}`);
                report.declined.push({ originalImport, reason: outcome.reason });
                return;
            }
            const { paths } = outcome;
            const isAmbiguous = outcome.isAmbiguous || canBeOutdated || isOtherName(answers[i], i);
            report.conversions.push({
                originalImport,
                convertedImport: isAmbiguous ? "" : this.restate(originalImport, paths[0]),
                moduleName: this.lastSegmentOf(originalImport),
                isAmbiguous,
                possiblePaths: isAmbiguous ? paths : undefined,
                canBeOutdated,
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
    private absoluteForm(importStatement: string, answer: CompilerAnswer): { paths: string[]; isAmbiguous: boolean } | { reason: string } {
        const { path, errors, column } = answer;
        const notAModule = errors.find(({ code }) => code === ERROR_NOT_A_MODULE);
        const ambiguous = errors.find(({ code }) => code === ERROR_AMBIGUOUS);

        let paths: string[];
        if (ambiguous) {
            // The compiler goes on with one of the meanings, and says when that
            // one is not a module.
            paths = this.pathsOfAmbiguousImport(importStatement, ambiguous, column).filter((candidate) => !(notAModule && candidate === path));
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

    /**
     * The modules an ambiguous import could name: each meaning of the ambiguous
     * segment, with the segments after it.
     *
     * @param nameColumn Where the last segment stands in the document.
     */
    private pathsOfAmbiguousImport(importStatement: string, error: CompilerError, nameColumn: number): string[] {
        const meanings = definitionPathsIn(error.message);
        const segments = referenceSegments(this.extractPathFromImport(importStatement));
        const candidates = segments.filter(({ text }) => meanings.some((meaning) => nameInPath(meaning) === text));
        // The error starts on the ambiguous segment, which matters for a name
        // that the reference has twice.
        const errorOffset = (segments[segments.length - 1]?.offset ?? 0) - (nameColumn - error.character);
        const ambiguous = candidates.find(({ offset }) => offset === errorOffset) ?? candidates[0];
        if (!ambiguous) return [];
        const after = segments.slice(segments.indexOf(ambiguous) + 1).map(({ text }) => text);
        return meanings.map((meaning) => [meaning, ...after].join("/"));
    }

    /**
     * Writes the relative form of absolute imports as one edit. An import stays
     * absolute when its relative form could name another module, and all of them
     * do when a Verse file changes before the edit, or when the server has not
     * read the files on the disk.
     *
     * Epic's own modules have no relative form, and count as nothing at all.
     * Call it in a turn.
     *
     * @param imports The imports to convert; every one of the document when omitted.
     */
    async convertToRelativePath(document: vscode.TextDocument, imports?: readonly ConvertibleImport[]): Promise<ConversionReport> {
        const { version } = document;
        imports ??= this.scan(document);
        const absolute = imports.filter(({ statement }) => this.isFullPathImport(statement));
        const report: ConversionReport = { conversions: [], unchanged: imports.length - absolute.length, declined: [] };
        const targets = absolute.filter(({ statement }) => !this.isBuiltinModule(statement));
        if (targets.length === 0) return report;

        const decline = (originalImport: string, reason: string) => {
            logger.debug("ImportPathConverter", `Not converted: ${originalImport}: ${reason}`);
            report.declined.push({ originalImport, reason });
        };

        const versePath = await this.projectPathHandler.getProjectVersePath(document.uri);
        const place = versePath && (await this.placeOf(document.uri, versePath));
        if (!place) {
            const reason = versePath ? "This file is not in the project's Content folder." : "No .uefnproject file was found for this file.";
            targets.forEach(({ statement }) => decline(statement, reason));
            return report;
        }

        // The symbols of an older compile can lack a second module with the name.
        if (!(await this.compileTracker.whenCurrent(COMPILE_TIMEOUT_MS))) {
            targets.forEach(({ statement }) => decline(statement, NO_ANSWER));
            return report;
        }

        const { changeCount } = this.compileTracker;
        const symbols = new SymbolLookup(RELATIVE_LOOKUP_LIMIT_MS);
        const aliases = scanModuleAliases(linesOf(document));
        const forms = await Promise.all(targets.map(({ statement }) => relativeForm(this.extractPathFromImport(statement), place.scopePath, place.project, symbols, aliases)));
        const candidates: ImportConversionResult[] = [];
        targets.forEach(({ statement, line }, i) => {
            const form = forms[i];
            if ("reason" in form) {
                decline(statement, form.reason);
                return;
            }
            if (!form.isFound) {
                decline(statement, `No module was found at ${this.extractPathFromImport(statement)}.`);
                return;
            }
            candidates.push({ originalImport: statement, convertedImport: this.restate(statement, form.reference), moduleName: this.lastSegmentOf(statement), isAmbiguous: false, line });
        });

        const areFilesRead = await this.serverFiles.areRead();
        let obstacle: string | undefined;
        if (document.version !== version) {
            obstacle = editFailureReason("rejected");
        } else if (this.compileTracker.changeCount !== changeCount) {
            obstacle = FILE_CHANGED;
        } else if (!areFilesRead) {
            obstacle = FILES_NOT_READ;
        }
        const replacements = candidates.map(toLineReplacement);
        const written = obstacle === undefined ? await this.write(document, replacements) : [];
        candidates.forEach((candidate, i) => {
            if (written.includes(replacements[i])) {
                report.conversions.push(candidate);
            } else {
                decline(candidate.originalImport, obstacle ?? editFailureReason("rejected"));
            }
        });
        return report;
    }

    /** The folder module that a file is in and its project, or null when the file is under no Content root that the project's Verse path addresses. */
    private async placeOf(documentUri: vscode.Uri, versePath: string): Promise<{ scopePath: string; project: ProjectRoot } | null> {
        const workspaceFolder = vscode.workspace.getWorkspaceFolder(documentUri);
        if (!workspaceFolder) return null;

        const directory = contentRelativeDirectory(workspaceFolder.uri.fsPath, documentUri.fsPath, await this.projectPathHandler.getRootPluginName(documentUri));
        if (directory === null) return null;
        const folders = directory.split("/").filter((folder) => folder !== "");
        const contentFolder = path.resolve(path.dirname(documentUri.fsPath), ...folders.map(() => ".."));
        return { scopePath: [versePath, ...folders].join("/"), project: { versePath, contentFolder } };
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
    private positionsOf(document: vscode.TextDocument, imports: readonly ConvertibleImport[]): (vscode.Position | undefined)[] {
        const lines = linesOf(document);
        return imports.map(({ statement, line: recordedLine }) => {
            const line = this.lineOf(document, statement, recordedLine);
            return line === -1 ? undefined : new vscode.Position(line, lines[line].search(/\S/) + this.nameColumn(statement));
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
        // A closed document still gives the text it had, and the edit would go
        // to the file on the disk, which can hold another one.
        if (document.isClosed) return [];

        const lines = linesOf(document);
        const edit = new vscode.WorkspaceEdit();
        const written = replacements.filter(({ from, to, line: recordedLine }) => {
            const line = this.lineOf(document, from, recordedLine);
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
