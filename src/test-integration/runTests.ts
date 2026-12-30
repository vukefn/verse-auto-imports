import * as fs from "fs";
import * as net from "net";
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
    // Epic's extension cannot be installed here, and path conversion refuses to
    // run without it. The stub has its id only; a test gives the answers.
    const epicExtensionStub = path.join(repoRoot, "test-fixtures", "epic-extension-stub");
    const extensionTestsPath = path.join(__dirname, "suite");
    const version = process.argv[2] === "minimum" ? minimumVSCodeVersion(repoRoot) : process.argv[2];

    // Run against a scratch copy of the fixture workspace: some flows under
    // test (Optimize Imports) save documents, and the checked-in fixtures must
    // stay pristine between runs.
    const workspaceSource = path.join(repoRoot, "test-fixtures", "integration-workspace");
    const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vai-itest-"));
    const workspaceRoot = path.join(scratchRoot, "workspace");
    fs.cpSync(workspaceSource, workspaceRoot, { recursive: true });
    const workspaceFile = path.join(workspaceRoot, "VerseAutoImportsIT.code-workspace");

    // test-electron keeps one profile for all versions, and an old VS Code must
    // not start on a profile that a newer one wrote. VS Code puts its IPC socket
    // here, and macOS limits that path to 103 characters, so keep names short.
    const userDataDir = path.join(scratchRoot, "user-data");

    const devToolsPort = await freePort();

    try {
        await runTests({
            version,
            extensionDevelopmentPath: [repoRoot, epicExtensionStub],
            extensionTestsPath,
            extensionTestsEnv: { VAI_DEVTOOLS_PORT: String(devToolsPort) },
            launchArgs: [workspaceFile, `--user-data-dir=${userDataDir}`, "--disable-extensions", "--disable-workspace-trust", "--disable-gpu", `--remote-debugging-port=${devToolsPort}`],
        });
    } finally {
        // Windows can hold profile files for a moment after VS Code exits.
        fs.rmSync(scratchRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
}

/** A port of the local machine that nothing listens on now. */
function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const { port } = server.address() as net.AddressInfo;
            server.close(() => resolve(port));
        });
    });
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
