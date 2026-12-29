import { findEpicServer } from "./epicServer";
import { ConvertedFile, convertFiles, FileConversion } from "./liveConversion";
import { compileVerse } from "./verseCompiler";
import { VerseSources } from "./verseProject";
import { CompileError } from "./verseServer";

/** A file whose imports are all converted. The file must compile after it, unless `errorCodes` says otherwise. */
export interface ConversionCase extends Omit<FileConversion, "file" | "typed"> {
    name: string;
    /** The folder of the file, the `Content` folder itself unless given. */
    folder?: string;
    text: string;
    /** The file before the user typed `text` over it. */
    before?: string;
    /** Other files that the user types over just before the conversion. */
    typedElsewhere?: VerseSources;
    /** The import block after the conversion. The text as it was when left out. */
    becomes?: string;
    /** For each import that is left as it was, a part of the reason. */
    declined?: RegExp[];
    /** The paths offered for the first import that the user has to confirm. */
    offered?: string[];
    /** Whether the time of the server's compile decides if the user has to confirm. */
    canAsk?: boolean;
    /** The errors that the file has before and after it. */
    errorCodes?: number[];
}

/**
 * Adds a test for each case, and one that all of them asked nothing but what
 * they say.
 *
 * One project and one server serve all cases, because the server takes longer
 * to start than to convert. An error of one file changes no answer in another
 * one.
 *
 * @param assetsDigest What UEFN generated for the project's assets.
 */
export function testConversions(modules: VerseSources, cases: readonly ConversionCase[], assetsDigest = ""): void {
    const tests = cases.map((testCase, i) => {
        const file = `${testCase.folder ? `${testCase.folder}/` : ""}case_${i}.verse`;
        return { ...testCase, file, typed: { ...testCase.typedElsewhere, ...(testCase.before && { [file]: testCase.text }) } };
    });

    let converted: Map<string, ConvertedFile>;
    let errorsAfter: CompileError[];

    beforeAll(async () => {
        const serverPath = findEpicServer();
        const sources = { ...modules, ...Object.fromEntries(tests.map(({ file, before, text }) => [file, before ?? text])) };
        const outcome = await convertFiles(serverPath, sources, tests, assetsDigest);
        converted = outcome.converted;
        ({ errors: errorsAfter } = await compileVerse(serverPath, outcome.sources, outcome.assetsDigest));
    });

    test.each(tests)("to $to: $name", ({ file, text, becomes, declined = [], offered, canAsk, errorCodes = [] }) => {
        const { text: after, report } = converted.get(file)!;

        expect(after).toBe(becomes ?? text);
        expect(report.declined.map(({ reason }) => reason)).toEqual(declined.map((reason) => expect.stringMatching(reason)));
        const asked = report.conversions.filter(({ isAmbiguous }) => isAmbiguous);
        if (!canAsk) expect([...(asked[0]?.possiblePaths ?? [])].sort()).toEqual([...(offered ?? [])].sort());
        expect(errorsAfter.filter((error) => error.file === file).map(({ code }) => Number(code))).toEqual(errorCodes);
    });
}

export function lines(...text: string[]): string {
    return text.join("\n") + "\n";
}
