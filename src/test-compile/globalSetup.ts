import { findEpicServer } from "./epicServer";

/** Ends the run before any test, and with a failure, when there is no server to compile with. */
export default function globalSetup(): void {
    console.log(`Compiling with ${findEpicServer()}`);
}
