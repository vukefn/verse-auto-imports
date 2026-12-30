import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { EXTENSION_ID } from "../suite/helpers";

const TEST_FILE = /(^|\/)(__tests__|__mocks__|test-[^/]+)\/|\.(test|itest|compile)\.[jt]s(\.map)?$/;

describe("package content", () => {
    it("registers no command for maintainers", async () => {
        const extension = vscode.extensions.getExtension(EXTENSION_ID);
        assert.ok(extension, `${EXTENSION_ID} not found in the test host`);
        await extension.activate();

        const registered = await vscode.commands.getCommands(true);

        assert.ok(registered.includes("verseAutoImports.exportDebugLogs"), "the extension registered no command");
        assert.ok(!registered.includes("verseAutoImports.captureDiagnosticsCorpus"));
    });

    it("holds the extension as one JavaScript file and no test file", () => {
        const extension = vscode.extensions.getExtension(EXTENSION_ID);
        assert.ok(extension, `${EXTENSION_ID} not found in the test host`);

        const files = fs.readdirSync(extension.extensionPath, { recursive: true, encoding: "utf8" }).map((file) => file.replace(/\\/g, "/"));

        assert.deepStrictEqual(
            files.filter((file) => /\.[cm]?js(\.map)?$/.test(file)),
            ["out/extension.js"],
        );
        assert.deepStrictEqual(
            files.filter((file) => TEST_FILE.test(file)),
            [],
        );
    });

    // An exported log holds stack traces, and nothing maps them back to the source.
    it("keeps the function names that a stack trace shows", () => {
        const extension = vscode.extensions.getExtension(EXTENSION_ID);
        assert.ok(extension, `${EXTENSION_ID} not found in the test host`);

        const bundle = fs.readFileSync(path.join(extension.extensionPath, "out", "extension.js"), "utf8");

        assert.match(bundle, /function getConfiguredDebounceDelay\(/);
    });
});
