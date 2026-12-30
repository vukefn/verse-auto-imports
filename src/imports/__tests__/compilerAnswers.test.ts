import * as vscode from "vscode";
import { askCompiler, compilerErrors, isAskingCompiler, isCompilerAvailable } from "../compilerAnswers";

const document = { uri: vscode.Uri.file("C:/Project/Content/a.verse") } as vscode.TextDocument;
const hover = () => vscode.commands.executeCommand as jest.Mock;
const diagnostics = () => vscode.languages.getDiagnostics as jest.Mock;
const shopHover = [{ contents: ["(/Verse.org:)Shop"] }];

afterEach(() => {
    jest.useRealTimers();
    hover().mockReset().mockResolvedValue(undefined);
    diagnostics().mockReset().mockReturnValue([]);
    (vscode.extensions.getExtension as jest.Mock).mockReset();
});

describe("isCompilerAvailable", () => {
    it.each(["epicgames.verse", "epicgames.verse-dev"])("finds %s", (installed) => {
        (vscode.extensions.getExtension as jest.Mock).mockImplementation((id: string) => (id === installed ? {} : undefined));
        expect(isCompilerAvailable()).toBe(true);
    });

    it("is false without either", () => {
        expect(isCompilerAvailable()).toBe(false);
    });
});

describe("compilerErrors", () => {
    it("reads both forms of a code, and leaves warnings out", () => {
        const at = (line: number) => ({ start: { line, character: 7 } });
        diagnostics().mockReturnValue([
            { code: 3588, message: "a", severity: vscode.DiagnosticSeverity.Error, range: at(1) },
            { code: { value: "3614" }, message: "b", severity: vscode.DiagnosticSeverity.Error, range: at(2) },
            { code: 3000, message: "c", severity: vscode.DiagnosticSeverity.Warning, range: at(3) },
            { code: "no-short-import", message: "of another extension", severity: vscode.DiagnosticSeverity.Error, range: at(4) },
        ]);

        expect(compilerErrors(document.uri)).toEqual([
            { code: "3588", message: "a", line: 1, character: 7 },
            { code: "3614", message: "b", line: 2, character: 7 },
        ]);
    });
});

describe("askCompiler", () => {
    const ask = async (timeoutMs: number, positions = [new vscode.Position(0, 8)] as (vscode.Position | undefined)[]) => {
        jest.useFakeTimers();
        const answer = askCompiler(
            document,
            () => positions,
            ([{ path }]) => path !== null,
            () => timeoutMs,
        );
        await jest.advanceTimersByTimeAsync(60_000);
        return answer;
    };

    it("asks again until the answers are complete", async () => {
        hover().mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("busy")).mockResolvedValue(shopHover);

        expect(await ask(1_000)).toEqual([{ path: "/Verse.org/Shop", errors: [], column: 8 }]);
    });

    it("does not return answers that an edit took away in the grace period", async () => {
        hover().mockResolvedValueOnce(shopHover).mockResolvedValueOnce([]).mockResolvedValue(shopHover);

        expect(await ask(1_000)).toMatchObject([{ path: "/Verse.org/Shop" }]);
    });

    it("gives up on answers that stay incomplete", async () => {
        hover().mockResolvedValue([]);

        expect(await ask(1_000)).toEqual([{ path: null, errors: [], column: 8 }]);
    });

    it("counts the limit again from the moment that it changes", async () => {
        jest.useFakeTimers();
        const start = Date.now();
        hover().mockImplementation(async () => (Date.now() - start >= 11_000 ? shopHover : []));

        const answer = askCompiler(
            document,
            () => [new vscode.Position(0, 8)],
            ([{ path }]) => path !== null,
            () => (Date.now() - start < 10_000 ? 30_000 : 3_000),
        );
        await jest.advanceTimersByTimeAsync(60_000);

        expect(await answer).toMatchObject([{ path: "/Verse.org/Shop" }]);
    });

    it("does not wait forever for a server that never answers", async () => {
        hover().mockReturnValue(new Promise(() => {}));

        expect(await ask(1_000)).toMatchObject([{ path: null }]);
    });

    it("tells a hover provider that the request is its own", async () => {
        let during = false;
        let elsewhere = true;
        hover().mockImplementation(async () => {
            during = isAskingCompiler(document, new vscode.Position(0, 8));
            elsewhere = isAskingCompiler(document, new vscode.Position(1, 8));
            return shopHover;
        });

        await ask(1_000);

        expect(during).toBe(true);
        expect(elsewhere).toBe(false);
        expect(isAskingCompiler(document, new vscode.Position(0, 8))).toBe(false);
    });

    it("has an empty answer for a name that is gone", async () => {
        expect(await ask(100, [undefined])).toEqual([{ path: null, errors: [], column: 0 }]);
        expect(hover()).not.toHaveBeenCalled();
    });
});
