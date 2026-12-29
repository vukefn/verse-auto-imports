import * as vscode from "vscode";
import { FileSystemWatcher } from "../../__mocks__/vscode";
import { ServerFiles } from "../ServerFiles";

const CONTENT = "C:/Project/Content";
const OLD = `${CONTENT}/Old/old.verse`;
const NEW = `${CONTENT}/New/new.verse`;

describe("ServerFiles", () => {
    let disk: Map<string, string>;
    let files: ServerFiles;
    let verseFiles: FileSystemWatcher;
    let projectFiles: FileSystemWatcher;
    let onEdit: (event: unknown) => void;
    let onOpen: (document: unknown) => void;
    let onClose: (document: unknown) => void;

    beforeEach(async () => {
        disk = new Map([
            [OLD, "Shelf := module:\n"],
            [NEW, "Count:int = 1\n"],
        ]);
        (vscode.workspace.findFiles as jest.Mock).mockImplementation(async () => [...disk.keys()].map((file) => vscode.Uri.file(file)));
        (vscode.workspace.fs.readFile as jest.Mock).mockImplementation(async ({ fsPath }: vscode.Uri) => {
            const text = disk.get(fsPath);
            if (text === undefined) throw new Error("ENOENT");
            return new TextEncoder().encode(text);
        });
        files = new ServerFiles();
        const lastListener = (event: unknown) => (event as jest.Mock).mock.lastCall![0] as (event: unknown) => void;
        onEdit = lastListener(vscode.workspace.onDidChangeTextDocument);
        onOpen = lastListener(vscode.workspace.onDidOpenTextDocument);
        onClose = lastListener(vscode.workspace.onDidCloseTextDocument);
        [verseFiles, projectFiles] = (vscode.workspace.createFileSystemWatcher as jest.Mock).mock.results.slice(-2).map(({ value }) => value as FileSystemWatcher);
        expect(await files.areRead()).toBe(true);
    });

    afterEach(() => {
        setOpen();
        (vscode.workspace.findFiles as jest.Mock).mockReset().mockResolvedValue([]);
        (vscode.workspace.fs.readFile as jest.Mock).mockReset().mockRejectedValue(new Error("ENOENT"));
    });

    const setOpen = (...open: string[]) => Object.assign(vscode.workspace, { textDocuments: open.map((file) => ({ uri: vscode.Uri.file(file) })) });
    const write = (file: string, text: string) => {
        const isNew = !disk.has(file);
        disk.set(file, text);
        if (isNew) verseFiles.fireCreate(file);
        else verseFiles.fireChange(file);
    };
    const remove = (file: string) => {
        disk.delete(file);
        verseFiles.fireDelete(file);
    };
    const edit = (file: string) => onEdit({ document: { uri: vscode.Uri.file(file) }, contentChanges: [{}] });
    const open = (file: string) => {
        setOpen(file);
        onOpen({ uri: vscode.Uri.file(file) });
    };
    const close = (file: string, text: string) => {
        setOpen();
        onClose({ uri: vscode.Uri.file(file), getText: () => text });
    };

    it("counts a deleted file, and one that is made in a known folder, as read", async () => {
        write(`${CONTENT}/New/second.verse`, "");
        remove(OLD);
        expect(await files.areRead()).toBe(true);

        write(OLD, "");
        expect(await files.areRead()).toBe(true);
    });

    it("counts a file as read that is made in a folder with Verse files only below it", async () => {
        write(`${CONTENT}/root.verse`, "");
        expect(await files.areRead()).toBe(true);
    });

    it("counts a file as read when its first text comes back", async () => {
        const text = disk.get(OLD)!;
        write(OLD, "");
        expect(await files.areRead()).toBe(false);
        write(OLD, text);
        expect(await files.areRead()).toBe(true);
    });

    it("counts a file as read when its event comes after the one of the project file", async () => {
        disk.set(`${CONTENT}/Made/made.verse`, "");
        projectFiles.fireChange("C:/Project/Project.vproject");
        verseFiles.fireCreate(`${CONTENT}/Made/made.verse`);
        expect(await files.areRead()).toBe(true);
    });

    it("does not count a file in a new folder as read", async () => {
        write(`${CONTENT}/Made/made.verse`, "");
        expect(await files.areRead()).toBe(false);

        setOpen(`${CONTENT}/Made/made.verse`);
        close(`${CONTENT}/Made/made.verse`, "");
        expect(await files.areRead()).toBe(false);
    });

    it("counts a new file as read when a second event brings the same text", async () => {
        write(`${CONTENT}/New/second.verse`, "A:int = 1\n");
        verseFiles.fireChange(`${CONTENT}/New/second.verse`);
        expect(await files.areRead()).toBe(true);

        write(`${CONTENT}/New/second.verse`, "A:int = 2\n");
        expect(await files.areRead()).toBe(false);
    });

    it("counts an open file as read when a program replaces it", async () => {
        setOpen(OLD);
        edit(OLD);
        disk.set(OLD, "A:int = 1\n");
        verseFiles.fireCreate(OLD);
        expect(await files.areRead()).toBe(true);
    });

    it("notices a file that changes while the files are listed", async () => {
        (vscode.workspace.findFiles as jest.Mock).mockImplementationOnce(async () => {
            const listed = [...disk.keys()].map((file) => vscode.Uri.file(file));
            write(OLD, "");
            return listed;
        });
        expect(await files.areRead()).toBe(false);
    });

    it("notices a renamed or moved folder without an event for its files", async () => {
        disk.set(`${CONTENT}/Older/old.verse`, disk.get(OLD)!);
        disk.delete(OLD);
        expect(await files.areRead()).toBe(false);
    });

    it("notices a deleted folder without an event for its files", async () => {
        disk.delete(OLD);
        expect(await files.areRead()).toBe(false);
    });

    it("does not count another text of a closed file as read, until an edit in it", async () => {
        write(OLD, "");
        expect(await files.areRead()).toBe(false);

        setOpen(OLD);
        expect(await files.areRead()).toBe(false);
        edit(OLD);
        expect(await files.areRead()).toBe(true);
    });

    it("does not count another text of a file as read that opens before its event", async () => {
        disk.set(OLD, "");
        open(OLD);
        verseFiles.fireChange(OLD);
        expect(await files.areRead()).toBe(false);

        close(OLD, "");
        expect(await files.areRead()).toBe(false);
    });

    it("counts a file as read that opens and closes without a change", async () => {
        open(OLD);
        expect(await files.areRead()).toBe(true);
        close(OLD, disk.get(OLD)!);
        expect(await files.areRead()).toBe(true);
    });

    it("counts the saves of an open file as read, also when it closes before the event", async () => {
        setOpen(OLD);
        write(OLD, "A:int = 1\r\n");
        disk.set(OLD, "A:int = 2\r\n");
        close(OLD, "A:int = 2\r\n");
        verseFiles.fireChange(OLD);
        expect(await files.areRead()).toBe(true);
    });

    it("does not count a file that closes without saving as read", async () => {
        setOpen(OLD);
        edit(OLD);
        close(OLD, "Unsaved := module:\n");
        expect(await files.areRead()).toBe(false);

        write(OLD, "Unsaved := module:\n");
        expect(await files.areRead()).toBe(true);
    });

    it("counts everything as read when the server loads the project again", async () => {
        write(OLD, "");
        write(`${CONTENT}/Made/made.verse`, "");
        projectFiles.fireChange("C:/Project/Project.vproject");
        expect(await files.areRead()).toBe(true);
    });

    it("ignores the digests, which each build writes again", async () => {
        write("C:/Project/Digests/Assets.digest.verse", "a");
        write("C:/Project/Digests/Assets.digest.verse", "b");
        expect(await files.areRead()).toBe(true);
    });
});
