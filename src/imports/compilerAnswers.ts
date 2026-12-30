import * as vscode from "vscode";
import { logger } from "../utils";
import { definitionPath } from "./importPaths";

/** Epic's Verse extension, whose language server gives the answers. */
const EPIC_EXTENSION_IDS = ["epicgames.verse", "epicgames.verse-dev"];

/** How long the first question may take: the server answers it after it compiled the project. */
const FIRST_ANSWER_TIMEOUT_MS = 30_000;

/** The form of the compiler's error codes. Its errors name no source, so only the code tells them from those of another extension. */
const COMPILER_CODE = /^\d{4}$/;

/** How long an import may stay unanswered in a document that the server already compiled. */
const LOOKUP_TIMEOUT_MS = 3_000;

/** The same for a document that it may not have compiled yet, as after the start of VS Code. */
const FIRST_COMPILE_TIMEOUT_MS = 30_000;

/** The compiler's codes for the errors about an import. */
export const ERROR_AMBIGUOUS = "3588";
export const ERROR_NOT_A_MODULE = "3614";
/** The module is not visible from here. Its path is right all the same. */
const ERROR_INACCESSIBLE = "3593";

const POLL_INTERVAL_MS = 150;

/**
 * How long to wait after an answer of a new compile before its errors are read.
 * The server sends both in the same millisecond, but in no promised order.
 */
const ERRORS_GRACE_MS = 200;

/** An error of the compiler. */
export interface CompilerError {
    code: string;
    message: string;
    /** The line it starts on. */
    line: number;
    /** The column it starts on, which is the one of the identifier for an error about a name. */
    character: number;
}

/** What the compiler says about one name in a document. */
export interface CompilerAnswer {
    /** The absolute path of the definition that the name resolves to, or null when it gives none. */
    path: string | null;
    /** The errors that start on the line of the name. */
    errors: CompilerError[];
    /** The column that the question was asked at. */
    column: number;
}

/** The compiler's current errors in a document, without those of other extensions. */
export function compilerErrors(uri: vscode.Uri): CompilerError[] {
    return vscode.languages
        .getDiagnostics(uri)
        .filter(({ severity }) => severity === vscode.DiagnosticSeverity.Error)
        .map(({ code, message, range }) => ({ code: String(typeof code === "object" ? code.value : code), message, line: range.start.line, character: range.start.character }))
        .filter(({ code }) => COMPILER_CODE.test(code));
}

/** Whether an error says that an import does not reach its module. */
export function isBlocking({ code }: CompilerError): boolean {
    return code !== ERROR_INACCESSIBLE;
}

/** Whether the compiler has said anything about an import. */
export function isDecided({ path, errors }: CompilerAnswer): boolean {
    return path !== null || errors.some(isBlocking);
}

/** The limit for `askCompiler` about the imports of a document, longer until the server has compiled it. */
export function lookupTimeout(uri: vscode.Uri): () => number {
    // A name that reaches nothing has an error, so silence without any error
    // means that the server is still starting.
    let hasCompiled = false;
    return () => {
        hasCompiled ||= compilerErrors(uri).length > 0;
        return hasCompiled ? LOOKUP_TIMEOUT_MS : FIRST_COMPILE_TIMEOUT_MS;
    };
}

/** Whether the extension that the answers come from is installed and enabled. */
export function isCompilerAvailable(): boolean {
    return EPIC_EXTENSION_IDS.some((id) => vscode.extensions.getExtension(id) !== undefined);
}

/**
 * Asks the compiler about the names at `positions` until `isComplete` accepts
 * the answers, and returns the last ones. It gives up after `timeoutMs()`, counted
 * from the first answers, and again from the moment that the limit changes.
 *
 * The answers right after an edit still describe the text before it, because
 * the server compiles later. So `isComplete` must tell the two apart.
 *
 * @param timeoutMs Read again for each question, because how long to wait can
 *   depend on what the server has said since.
 * @param positions Read again for each question, because the user can edit the
 *   document meanwhile. Undefined for a name that is no longer there, which
 *   gets an empty answer.
 */
export async function askCompiler(
    document: vscode.TextDocument,
    positions: () => readonly (vscode.Position | undefined)[],
    isComplete: (answers: readonly CompilerAnswer[]) => boolean,
    timeoutMs: () => number,
): Promise<CompilerAnswer[]> {
    let answers = await askOnce(document, positions(), FIRST_ANSWER_TIMEOUT_MS);
    let limitMs = timeoutMs();
    let start = Date.now();
    const timeLeft = () => {
        const newLimitMs = timeoutMs();
        if (newLimitMs !== limitMs) [limitMs, start] = [newLimitMs, Date.now()];
        return start + limitMs - Date.now();
    };

    // Complete twice in a row, because an edit in the grace period can take the
    // answers away again.
    for (let wasComplete = false; ;) {
        const complete = isComplete(answers);
        if (complete ? wasComplete : timeLeft() <= 0) return answers;

        wasComplete = complete;
        await delay(complete ? ERRORS_GRACE_MS : POLL_INTERVAL_MS);
        answers = await askOnce(document, positions(), Math.max(timeLeft(), POLL_INTERVAL_MS));
    }
}

async function askOnce(document: vscode.TextDocument, positions: readonly (vscode.Position | undefined)[], timeoutMs: number): Promise<CompilerAnswer[]> {
    const paths = await Promise.all(positions.map((position) => (position ? definitionAt(document, position, timeoutMs) : null)));
    const errors = compilerErrors(document.uri);

    return positions.map((position, i) => ({
        path: paths[i],
        errors: errors.filter(({ line }) => line === position?.line),
        column: position?.character ?? 0,
    }));
}

const openHoverRequests = new Set<{ uri: string; position: vscode.Position }>();

/** Whether a hover request for this place can come from `askCompiler`, and not from the pointer of the user. */
export function isAskingCompiler({ uri }: vscode.TextDocument, { line, character }: vscode.Position): boolean {
    return [...openHoverRequests].some((request) => request.uri === uri.toString() && request.position.line === line && request.position.character === character);
}

async function definitionAt(document: vscode.TextDocument, position: vscode.Position, timeoutMs: number): Promise<string | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const request = { uri: document.uri.toString(), position };
    openHoverRequests.add(request);
    try {
        const hovers = await Promise.race([
            vscode.commands.executeCommand<vscode.Hover[] | undefined>("vscode.executeHoverProvider", document.uri, position),
            new Promise<undefined>((resolve) => {
                timer = setTimeout(() => resolve(undefined), timeoutMs);
            }),
        ]);
        for (const content of (hovers ?? []).flatMap(({ contents }) => contents)) {
            const path = definitionPath(typeof content === "string" ? content : content.value);
            if (path) return path;
        }
    } catch (error) {
        logger.debug("compilerAnswers", `Hover failed at line ${position.line + 1}: ${error}`);
    } finally {
        openHoverRequests.delete(request);
        clearTimeout(timer);
    }
    return null;
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
