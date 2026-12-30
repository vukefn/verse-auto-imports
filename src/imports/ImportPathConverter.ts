import * as vscode from "vscode";
import { logger } from "../utils";
import { ProjectPathHandler } from "../project";
import { askCompiler, CompilerAnswer, CompilerError, compilerErrors, isCompilerAvailable } from "./compilerAnswers";
import { CompileTracker } from "./CompileTracker";
import { editFailureReason } from "./EditOutcome";
import { ImportFormatter } from "./ImportFormatter";
import { contentPlace, definitionPathsIn, firstUnlexableSegment, isEpicPath, isInProject, nameInPath, namesSameModule, pathSegments, referenceSegments } from "./importPaths";
import { ConvertibleImport, scanConvertibleImports } from "./ImportScanner";
import { LINE_SPLIT } from "./lineClassification";
import { scanModuleAliases } from "./moduleAliases";
import { LineTracker } from "./LineTracker";
import { presentMeanings, PresentMeaning, PresentMeanings } from "./PresentModules";
import { ProjectRoot, relativeForm, secondMeaning } from "./relativeForm";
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
    /** Why the user must confirm the server's answer: the present files do not agree with it, or they could not tell. */
    doubt?: "outdated" | "unchecked";
    /**
     * The line the conversion acts on, as it was when the turn began. Two lines can
     * hold the same statement, so this decides which one the edit is for.
     */
    line?: number;
}

/** An import that can be converted, and the form that it would get. */
export interface OfferedConversion extends ConvertibleImport {
    target: "absolute" | "relative";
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

/** The folder module that a file is in, and its project. */
interface Place {
    scopePath: string;
    project: ProjectRoot;
}

/** The paths that a relative import can mean. One can still be ambiguous, when no `using` can write the other ones. */
interface AbsolutePaths {
    paths: string[];
    isAmbiguous: boolean;
    /** The path of a meaning that the compiler dropped because it is no module, such as a class. */
    dropped?: string;
}

/** One import line as it is, without its indentation, and as it has to become. */
interface LineReplacement {
    from: string;
    to: string;
    line?: number;
}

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

/** How long a conversion waits for the compile of the last edit. */
const COMPILE_TIMEOUT_MS = 10_000;

/** How long a symbol lookup waits for a server that is silent, as it is while it compiles the last edit. */
const SYMBOL_LOOKUP_LIMIT_MS = 10_000;

const NO_ANSWER = "The Verse language server gave no answer for this import. Fix any syntax errors in the file, then try again.";
const FILES_NOT_READ = "The project's Verse files could not be read. Try again in a moment.";

/**
 * Converts a `using` between the absolute Verse path of a module and the relative
 * reference to it. The compiler can have read older files, so the present files
 * have to agree with its answer.
 */
export class ImportPathConverter implements vscode.Disposable {
    private readonly formatter = new ImportFormatter();

    /** The last turn of each document, for the next one to wait on. */
    private readonly lastTurns = new Map<string, Promise<unknown>>();

    /** Where the lines of each document went during its turn. */
    private readonly lineTrackers = new Map<string, LineTracker>();

    /** Sees every edit from the start of the extension, because a conversion can come right after one. */
    private readonly compileTracker = new CompileTracker();

    constructor(private readonly projectPathHandler: ProjectPathHandler) {}

    dispose(): void {
        this.compileTracker.dispose();
    }

    /** Whether Epic's Verse extension is there to ask. No conversion works without it. */
    isAvailable(): boolean {
        return isCompilerAvailable();
    }

    /**
     * Runs `work` when the earlier turns of the document are over. One turn holds
     * one conversion with all its edits, because the next one reads what it writes.
     * A turn inside a turn of the same document never starts.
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
     * only that line counts, wherever it went. Without one, it is the first line
     * that a conversion can act on.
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
    isAbsolutePathImport(importStatement: string): boolean {
        const path = this.extractPathFromImport(importStatement);
        return path.startsWith("/") || path.includes("@fortnite.com");
    }

    /**
     * Whether an import comes from Fortnite.com, UnrealEngine.com or Verse.org,
     * which have no relative form.
     */
    isBuiltinModule(importStatement: string): boolean {
        return isEpicPath(this.extractPathFromImport(importStatement));
    }

    /** The imports of a document that a conversion can act on, each with the form it can go to. */
    offeredConversions(document: vscode.TextDocument): OfferedConversion[] {
        return scanConvertibleImports(linesOf(document))
            .filter(({ statement }) => !this.isBuiltinModule(statement))
            .map((found) => ({ ...found, target: this.isAbsolutePathImport(found.statement) ? "relative" : "absolute" }));
    }

    /** The offered conversion of the import on `line`. Scans the file only when that line can hold an import, so it can run at each cursor move. */
    offeredConversionAt(document: vscode.TextDocument, line: number): OfferedConversion | undefined {
        if (!document.lineAt(line).text.includes("using")) return undefined;
        return this.offeredConversions(document).find((offered) => offered.line === line);
    }

    /**
     * The path that a conversion would write, or undefined when there is no single
     * one or it is not known after `timeoutMs`. Writes nothing and needs no turn.
     */
    async previewPath(document: vscode.TextDocument, { target, statement, line }: OfferedConversion, timeoutMs: number, token: vscode.CancellationToken): Promise<string | undefined> {
        if (!this.isAvailable()) return undefined;

        let isOver = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const imports = [{ statement, line }];
        const isAbandoned = () => isOver || token.isCancellationRequested;
        const resolved = target === "absolute" ? this.convertToAbsolutePath(document, imports, isAbandoned) : this.resolveRelativePath(document, imports, isAbandoned);
        try {
            const report = await Promise.race([
                resolved,
                new Promise<undefined>((resolve) => {
                    timer = setTimeout(() => resolve(undefined), timeoutMs);
                }),
            ]);
            const conversion = report?.conversions[0];
            return conversion && !conversion.isAmbiguous ? this.extractPathFromImport(conversion.convertedImport) : undefined;
        } catch (error) {
            logger.debug("ImportPathConverter", `No preview for: ${statement}: ${error}`);
            return undefined;
        } finally {
            isOver = true;
            clearTimeout(timer);
        }
    }

    /**
     * Finds the absolute form of relative imports, and writes nothing. Call it in a
     * turn, together with the `applyConversion` calls for its result.
     *
     * An import comes back `isAmbiguous` when the compiler calls its name
     * ambiguous, or when the present files give it another meaning.
     *
     * @param imports The imports to convert; every one of the document when
     * omitted.
     * @param isAbandoned Whether nobody waits for the result any more, which ends
     * the questions to the compiler.
     */
    async convertToAbsolutePath(document: vscode.TextDocument, imports?: readonly ConvertibleImport[], isAbandoned: () => boolean = () => false): Promise<ConversionReport> {
        imports ??= this.scan(document);
        const relative = imports.filter(({ statement }) => !this.isAbsolutePathImport(statement));
        const report: ConversionReport = { conversions: [], unchanged: imports.length - relative.length, declined: [] };
        if (relative.length === 0) return report;

        await this.compileTracker.whenCompiled(COMPILE_TIMEOUT_MS);
        if (isAbandoned()) return report;

        const place = await this.placeOf(document.uri);
        const readFiles = () => this.meaningsNow(document, relative, place);
        const positions = () => this.positionsOf(document, relative);
        // A name that reaches nothing has an error, so silence without any error
        // means that the server is still starting.
        let hasCompiled = false;
        const timeoutMs = () => {
            hasCompiled ||= compilerErrors(document.uri).length > 0;
            return hasCompiled ? ABSOLUTE_LOOKUP_TIMEOUT_MS : FIRST_COMPILE_TIMEOUT_MS;
        };
        const isGone = ({ statement, line }: ConvertibleImport) => this.lineOf(document, statement, line) === -1;
        let answers = await askCompiler(document, positions, (all) => isAbandoned() || all.every((answer, i) => isDecided(answer) || isGone(relative[i])), timeoutMs);

        // The files can be newer than the compile. A path or an error is then the
        // one for the text before it, and another compile can follow.
        let meanings = await readFiles();
        const doubtOf = (form: AbsolutePaths, i: number): ImportConversionResult["doubt"] => {
            const meaning = meanings[i];
            if (typeof place === "string" || (meaning && isOfOtherPlugin(form, meaning, place))) {
                return this.compileTracker.isCurrent() && this.endsInReference(form.paths[0], relative[i].statement) ? undefined : "unchecked";
            }
            if (!meaning) return "unchecked";
            return agrees(form, meaning, place) ? undefined : "outdated";
        };
        const canBeOld = (answer: CompilerAnswer, i: number) => {
            if (isGone(relative[i])) return false;
            const form = this.absoluteForm(relative[i].statement, answer);
            return "reason" in form || doubtOf(form, i) !== undefined;
        };
        if (answers.some((answer, i) => isDecided(answer) && canBeOld(answer, i))) {
            const second = await askCompiler(
                document,
                positions,
                (all) => isAbandoned() || !all.some(canBeOld),
                () => SECOND_LOOK_TIMEOUT_MS,
            );
            // An import that lost its answer meanwhile keeps the one it had.
            answers = second.map((answer, i) => (isDecided(answer) ? answer : answers[i]));
            meanings = await readFiles();
        }

        relative.forEach((relativeImport, i) => {
            const { statement: originalImport, line } = relativeImport;
            const outcome = isGone(relativeImport) ? { reason: editFailureReason("rejected") } : this.absoluteForm(originalImport, answers[i]);
            if ("reason" in outcome) {
                report.declined.push(declinedConversion(originalImport, outcome.reason));
                return;
            }
            const doubt = doubtOf(outcome, i);
            const isAmbiguous = outcome.isAmbiguous || doubt !== undefined;
            const paths = doubt === "outdated" && typeof place !== "string" ? pathsToConfirm(outcome, meanings[i]!, place) : outcome.paths;
            report.conversions.push({
                originalImport,
                convertedImport: isAmbiguous ? "" : this.restate(originalImport, paths[0]),
                moduleName: this.lastSegmentOf(originalImport),
                isAmbiguous,
                possiblePaths: isAmbiguous ? paths : undefined,
                doubt,
                line,
            });
        });
        return report;
    }

    /** What relative imports mean in the present files, each undefined when that cannot be told. */
    private async meaningsNow(document: vscode.TextDocument, imports: readonly ConvertibleImport[], place: Place | string): Promise<(PresentMeanings | undefined)[]> {
        if (typeof place === "string") return imports.map(() => undefined);
        const references = () => imports.map(({ statement, line }) => ({ reference: this.extractPathFromImport(statement), line: this.lineOf(document, statement, line) }));
        return presentMeanings(document, references, place.scopePath, place.project, new SymbolLookup(SYMBOL_LOOKUP_LIMIT_MS));
    }

    /** Whether the last segments of an absolute path are the ones that a relative import names. */
    private endsInReference(path: string, importStatement: string): boolean {
        const names = referenceSegments(this.extractPathFromImport(importStatement)).map(({ text }) => text);
        const tail = pathSegments(path).slice(-names.length);
        return names.length === tail.length && names.every((name, i) => name === tail[i]);
    }

    /** The paths a relative import can mean by the compiler's answer, or why there is none to write. */
    private absoluteForm(importStatement: string, answer: CompilerAnswer): AbsolutePaths | { reason: string } {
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
        const dropped = notAModule && path !== null ? path : undefined;
        return writable.length > 0 ? { paths: writable, isAmbiguous: paths.length > 1, dropped } : { reason: `'${firstUnlexableSegment(paths[0])}' cannot appear in a Verse path.` };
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
     * absolute when its relative form could name another module, and all of them do
     * when the document changes before the edit. Epic's own modules are not
     * counted. Call it in a turn.
     *
     * @param imports The imports to convert; every one of the document when
     * omitted.
     */
    async convertToRelativePath(document: vscode.TextDocument, imports?: readonly ConvertibleImport[]): Promise<ConversionReport> {
        const { version } = document;
        const { conversions: candidates, unchanged, declined } = await this.resolveRelativePath(document, imports ?? this.scan(document));
        const report: ConversionReport = { conversions: [], unchanged, declined };

        const replacements = candidates.map(toLineReplacement);
        const written = document.version === version ? await this.write(document, replacements) : [];
        candidates.forEach((candidate, i) => {
            if (written.includes(replacements[i])) {
                report.conversions.push(candidate);
            } else {
                report.declined.push(declinedConversion(candidate.originalImport, editFailureReason("rejected")));
            }
        });
        return report;
    }

    /** Finds the relative form of absolute imports, and writes nothing. The report is empty when `isAbandoned` ended the work. */
    private async resolveRelativePath(document: vscode.TextDocument, imports: readonly ConvertibleImport[], isAbandoned: () => boolean = () => false): Promise<ConversionReport> {
        const absolute = imports.filter(({ statement }) => this.isAbsolutePathImport(statement));
        const report: ConversionReport = { conversions: [], unchanged: imports.length - absolute.length, declined: [] };
        const targets = absolute.filter(({ statement }) => !this.isBuiltinModule(statement));
        if (targets.length === 0) return report;

        const decline = (originalImport: string, reason: string) => report.declined.push(declinedConversion(originalImport, reason));

        const place = await this.placeOf(document.uri);
        if (typeof place === "string") {
            targets.forEach(({ statement }) => decline(statement, place));
            return report;
        }

        await this.compileTracker.whenCompiled(COMPILE_TIMEOUT_MS);
        if (isAbandoned()) return report;

        const symbols = new SymbolLookup(SYMBOL_LOOKUP_LIMIT_MS);
        const aliases = scanModuleAliases(linesOf(document));
        const forms = await Promise.all(targets.map(({ statement }) => relativeForm(this.extractPathFromImport(statement), place.scopePath, place.project, symbols, aliases)));
        if (isAbandoned()) return report;

        const converted: (ConvertibleImport & { reference: string })[] = [];
        targets.forEach(({ statement, line }, i) => {
            const form = forms[i];
            if ("reason" in form) {
                decline(statement, form.reason);
            } else {
                converted.push({ statement, line, reference: form.reference });
            }
        });

        const references = () => converted.map(({ statement, line, reference }) => ({ reference, line: this.lineOf(document, statement, line) }));
        const meanings = await presentMeanings(document, references, place.scopePath, place.project, symbols);
        converted.forEach(({ statement, line, reference }, i) => {
            const obstacle = obstacleTo(reference, this.extractPathFromImport(statement), meanings[i], place);
            if (obstacle === undefined) {
                report.conversions.push({ originalImport: statement, convertedImport: this.restate(statement, reference), moduleName: this.lastSegmentOf(statement), isAmbiguous: false, line });
            } else {
                decline(statement, obstacle);
            }
        });

        return report;
    }

    /** Where a file is, or the reason when it is under no Content folder that the project's Verse path addresses. */
    private async placeOf(documentUri: vscode.Uri): Promise<Place | string> {
        const versePath = await this.projectPathHandler.getProjectVersePath(documentUri);
        const projectDirectory = await this.projectPathHandler.getProjectFileDirectory(documentUri);
        if (!versePath || projectDirectory === null) return "No .uefnproject file was found for this file.";

        const workspaceFolder = vscode.workspace.getWorkspaceFolder(documentUri)?.uri.fsPath;
        const rootPluginName = await this.projectPathHandler.getRootPluginName(documentUri);
        const content = workspaceFolder === undefined ? null : contentPlace(workspaceFolder, documentUri.fsPath, projectDirectory, rootPluginName);
        if (!content) return "This file is not in the project's Content folder.";
        const { contentFolder, directory } = content;
        return { scopePath: [versePath, ...directory.split("/").filter((folder) => folder !== "")].join("/"), project: { versePath, contentFolder } };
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
     * Writes a conversion over the line it came from, with that line's indentation
     * and trailing comment. False when the line is gone, the edit fails, or an
     * ambiguous conversion has no `selectedPath`.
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

function declinedConversion(originalImport: string, reason: string): DeclinedConversion {
    logger.debug("ImportPathConverter", `Not converted: ${originalImport}: ${reason}`);
    return { originalImport, reason };
}

/** Whether the present files give an import the same modules as the compiler. */
function agrees(form: AbsolutePaths, meanings: PresentMeanings, place: Place): boolean {
    const { paths, isAmbiguous } = form;
    const { versePath } = place.project;
    const isSame = (a: string, b: string) => namesSameModule(a, b, versePath);
    const modules = modulesIn(meanings, form, place);
    if (!isAmbiguous) return modules.length === 1 && modules[0].isDeclared && isSame(modules[0].path, paths[0]);

    const isPresent = (candidate: string) => modules.some((module) => module.isDeclared && isSame(module.path, candidate));
    return (
        modules.filter(isWritable).every((module) => paths.some((candidate) => isSame(candidate, module.path))) &&
        paths.every((candidate) => !isInProject(candidate, versePath) || isPresent(candidate))
    );
}

/**
 * What the user can pick from when the compiler and the present files do not agree:
 * what the files give, or else the compiler's paths. A path in another plugin stays
 * too, because the check cannot see into one.
 */
function pathsToConfirm(form: AbsolutePaths, meanings: PresentMeanings, place: Place): string[] {
    const present = modulesIn(meanings, form, place).filter((module) => module.isDeclared && isWritable(module));
    if (present.length === 0) return form.paths;
    const elsewhere = form.paths.filter((candidate) => isInOtherPlugin(candidate, place));
    return [...new Set([...present.map((module) => module.path), ...elsewhere])];
}

/**
 * The present modules without the meaning that the compiler dropped. Outside the
 * project they come from the server's list, which holds more than modules.
 */
function modulesIn({ modules }: PresentMeanings, { dropped }: AbsolutePaths, place: Place): PresentMeaning[] {
    return modules.filter((module) => module.path !== dropped || isInProject(module.path, place.project.versePath));
}

/** Whether the compiler alone can say what an import means, because it names a module of another plugin and nothing in the present files. */
function isOfOtherPlugin(form: AbsolutePaths, meanings: PresentMeanings, place: Place): boolean {
    return modulesIn(meanings, form, place).length === 0 && form.paths.every((candidate) => isInOtherPlugin(candidate, place));
}

function isInOtherPlugin(versePath: string, { project }: Place): boolean {
    return !isInProject(versePath, project.versePath) && !isEpicPath(versePath);
}

function isWritable({ path }: { path: string }): boolean {
    return firstUnlexableSegment(path) === null;
}

/** Why `reference` cannot replace the absolute path `target` in the present files, or undefined when it can. */
function obstacleTo(reference: string, target: string, meanings: PresentMeanings | undefined, { project }: Place): string | undefined {
    if (!meanings) return FILES_NOT_READ;
    const isTarget = ({ path }: { path: string }) => namesSameModule(path, target, project.versePath);
    const { modules, others } = meanings;
    if (!modules.some((module) => module.isDeclared && isTarget(module))) return `No module was found at ${target}.`;
    if (modules.length > 1) return secondMeaning(reference, (modules.find((module) => !isTarget(module)) ?? modules[0]).path);
    return others.length > 0 ? secondMeaning(referenceSegments(reference)[0].text, others[0]) : undefined;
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
