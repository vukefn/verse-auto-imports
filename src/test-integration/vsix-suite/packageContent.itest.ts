import * as assert from "assert";
import * as fs from "fs";
import * as vscode from "vscode";
import { EXTENSION_ID } from "../suite/helpers";

const TEST_FILE = /(^|\/)(__tests__|__mocks__|test-[^/]+)\/|\.(test|itest|compile)\.[jt]s(\.map)?$/;

describe("package content", () => {
    it("holds the compiled extension and no test file", () => {
        const extension = vscode.extensions.getExtension(EXTENSION_ID);
        assert.ok(extension, `${EXTENSION_ID} not found in the test host`);

        const files = fs.readdirSync(extension.extensionPath, { recursive: true, encoding: "utf8" }).map((file) => file.replace(/\\/g, "/"));

        assert.ok(files.includes("out/extension.js"), `no compiled extension in ${extension.extensionPath}`);
        assert.deepStrictEqual(
            files.filter((file) => TEST_FILE.test(file)),
            [],
        );
    });
});
