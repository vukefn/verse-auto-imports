import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { runTests } from "@vscode/test-electron";

/**
 * Launches the Layer-2 integration suite: downloads VS Code, opens the fake
 * UEFN fixture workspace, loads this extension from the repository root, and
 * runs the mocha suite inside the extension host.
 *
 * The manifest's own `languages` contribution is what gives `.verse` the
 * `verse` language id here, so the activation suite fails if that
 * contribution is ever dropped.
 *
 * The optional first CLI argument picks the VS Code version: `minimum` for the
 * oldest one that `engines.vscode` permits, or a version number. Without it the
 * suite runs on the newest stable version.
 */
async function main(): Promise<void> {
    // When the harness itself is started from a VS Code integrated terminal,
    // ELECTRON_RUN_AS_NODE=1 is inherited and makes the downloaded VS Code
    // run as plain Node, which then tries to execute the workspace file as a
    // script. Clear it so the test instance starts as a real VS Code.
    delete process.env.ELECTRON_RUN_AS_NODE;

    const repoRoot = path.resolve(__dirname, "..", "..");
    const extensionTestsPath = path.join(__dirname, "suite");
    const version = process.argv[2] === "minimum" ? minimumVSCodeVersion(repoRoot) : process.argv[2];

    // Run against a scratch copy of the fixture workspace: some flows under
    // test (Optimize Imports) save documents, and the checked-in fixtures must
    // stay pristine between runs.
    const workspaceSource = path.join(repoRoot, "test-fixtures", "integration-workspace");
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "verse-auto-imports-itest-"));
    fs.cpSync(workspaceSource, workspaceRoot, { recursive: true });
    const workspaceFile = path.join(workspaceRoot, "VerseAutoImportsIT.code-workspace");

    try {
        await runTests({
            version,
            extensionDevelopmentPath: repoRoot,
            extensionTestsPath,
            launchArgs: [workspaceFile, "--disable-extensions", "--disable-workspace-trust", "--disable-gpu"],
        });
    } finally {
        fs.rmSync(workspaceRoot, { recursive: true, force: true });
    }
}

function minimumVSCodeVersion(repoRoot: string): string {
    const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as { engines: { vscode: string } };
    const minimum = /^\^(\d+\.\d+\.\d+)$/.exec(manifest.engines.vscode)?.[1];
    if (!minimum) {
        throw new Error(`Cannot read a minimum version from engines.vscode "${manifest.engines.vscode}"`);
    }
    return minimum;
}

main().catch((error: unknown) => {
    console.error("Integration test run failed:", error);
    process.exitCode = 1;
});
