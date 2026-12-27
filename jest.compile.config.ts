import type { Config } from "jest";
import unitTests from "./jest.config.ts";

/** `npm run test:compile`: needs Epic's language server, so `npm test` must not pick it up. */
const config: Config = {
    ...unitTests,
    testMatch: ["**/*.compile.ts"],
    globalSetup: "<rootDir>/src/test-compile/globalSetup.ts",
    // Two compiles of up to a minute each, and a little for the edit.
    testTimeout: 130_000,
    // Each one is a server that keeps a core busy.
    maxConcurrency: 4,
};

export default config;
