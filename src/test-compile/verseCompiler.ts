import { VerseSources, withVerseProject } from "./verseProject";
import { CompileError, withVerseServer } from "./verseServer";

/** How long the server may take to compile a project before the run counts as broken. */
const COMPILE_TIMEOUT_MS = 60_000;

/**
 * How long the server must stay silent before its answer counts as complete.
 * It publishes the files of a compile in one burst, a few milliseconds apart.
 */
const SILENCE_MS = 1_000;

/**
 * A file with one certain error, compiled beside the sources. The server
 * publishes nothing for a file without errors, so silence alone cannot tell a
 * clean compile from one that never ran. This file's error can.
 */
const CANARY_FILE = "compile_canary.verse";
const CANARY_TEXT = "CompileCanary:int = NoSuchCanaryValue\n";

/**
 * Compiles `sources` as one Verse project and returns the errors in them.
 *
 * Errors in the digests are left out: Epic's own digests give some, whatever
 * the project holds. Throws when the server ends early or gives no answer, so
 * a compile that did not happen can never read as one without errors.
 */
export async function compileVerse(serverPath: string, sources: VerseSources, assetsDigest = ""): Promise<CompileError[]> {
    return withVerseProject({ ...sources, [CANARY_FILE]: CANARY_TEXT }, assetsDigest, async (project) => {
        const published = new Map<string, CompileError[]>();
        let timeout: NodeJS.Timeout | undefined;
        let silence: NodeJS.Timeout | undefined;
        let complete = (): void => {};

        const onErrors = (file: string, errors: CompileError[]): void => {
            published.set(file, errors);
            // Any file will do, not only the canary: a syntax error in the
            // sources ends the compile before the canary's error.
            if ([...published.values()].some((fileErrors) => fileErrors.length > 0)) {
                clearTimeout(silence);
                silence = setTimeout(() => complete(), SILENCE_MS);
            }
        };

        try {
            await withVerseServer(serverPath, project, [...Object.keys(sources), CANARY_FILE], onErrors, async (server) => {
                const completed = new Promise<void>((resolve, reject) => {
                    complete = resolve;
                    timeout = setTimeout(() => reject(new Error(`The Verse language server published no diagnostics for the project in ${COMPILE_TIMEOUT_MS / 1000} s`)), COMPILE_TIMEOUT_MS);
                });
                // Only one file is opened: the server compiles the whole
                // project again for each one, and reads the others from disk.
                await server.open(CANARY_FILE, CANARY_TEXT);
                await completed;
            });
        } finally {
            clearTimeout(timeout);
            clearTimeout(silence);
        }

        published.delete(CANARY_FILE);
        return [...published.values()].flat();
    });
}
