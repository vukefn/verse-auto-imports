import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { findEpicServer, newestFirst, SERVER_PATH_VARIABLE } from "../epicServer";

describe("newestFirst", () => {
    it("orders by changelist, not by version", () => {
        expect(newestFirst(["epicgames.verse-1.0.300", "epicgames.verse-0.0.1000", "epicgames.verse-0.0.400"])).toEqual([
            "epicgames.verse-0.0.1000",
            "epicgames.verse-0.0.400",
            "epicgames.verse-1.0.300",
        ]);
    });

    it("skips other extensions", () => {
        expect(newestFirst(["other.verse-0.0.5", "epicgames.verse-tools-0.0.6", "epicgames.verse-0.0.4"])).toEqual(["epicgames.verse-0.0.4"]);
    });
});

describe("findEpicServer", () => {
    let folder: string;

    beforeEach(() => {
        folder = fs.mkdtempSync(path.join(os.tmpdir(), "epic-server-test-"));
    });

    afterEach(() => {
        fs.rmSync(folder, { recursive: true, force: true });
    });

    it("takes the path from the environment", () => {
        const server = path.join(folder, "server");
        fs.writeFileSync(server, "");
        expect(findEpicServer({ [SERVER_PATH_VARIABLE]: server }, folder)).toBe(server);
    });

    it("throws when the environment names a missing file, and does not search on", () => {
        expect(() => findEpicServer({ [SERVER_PATH_VARIABLE]: path.join(folder, "missing") }, folder)).toThrow(/Nothing was compiled/);
    });

    it("throws when no extension is installed", () => {
        expect(() => findEpicServer({}, folder)).toThrow(/Nothing was compiled/);
        expect(() => findEpicServer({}, path.join(folder, "missing"))).toThrow(/Nothing was compiled/);
    });
});
