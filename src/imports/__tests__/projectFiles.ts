import * as path from "path";
import * as vscode from "vscode";

/** The Content folder of the project that `serveFiles` puts on the disk. */
export const CONTENT_FOLDER = "C:/Project/Content";

/** The URI of a file, named by its path from the Content folder. */
export function uriOf(file: string): vscode.Uri {
    return vscode.Uri.file(path.normalize(path.posix.join(CONTENT_FOLDER, file)));
}

/**
 * Makes VS Code read `files` as the disk, each named by its path from the
 * Content folder. A later change of the object is a change of the disk.
 */
export function serveFiles(files: Record<string, string>): void {
    // A path that was resolved on Linux has the working folder before the drive.
    const inContent = (fsPath: string) => path.posix.relative(CONTENT_FOLDER, fsPath.replace(/\\/g, "/").replace(/^.*(?=C:\/)/, ""));
    const isBelow = (file: string, folder: string) => folder === "" || file.startsWith(`${folder}/`);

    jest.mocked(vscode.workspace.fs.readFile).mockImplementation(async ({ fsPath }) => {
        const text = files[inContent(fsPath)];
        if (text === undefined) throw new Error("ENOENT");
        return new TextEncoder().encode(text);
    });
    jest.mocked(vscode.workspace.fs.readDirectory).mockImplementation(async ({ fsPath }) => {
        const folder = inContent(fsPath);
        const below = Object.keys(files).filter((file) => isBelow(file, folder) && !(folder === "" && file.startsWith("..")));
        if (below.length === 0 && folder !== "") throw new Error("ENOENT");
        const names = below.map((file) => file.slice(folder === "" ? 0 : folder.length + 1).split("/"));
        return [...new Map(names.map(([name, ...rest]) => [name, rest.length > 0 ? vscode.FileType.Directory : vscode.FileType.File]))];
    });
    jest.mocked(vscode.workspace.findFiles).mockImplementation(async (pattern) => {
        const isFound = (file: string) => {
            if (typeof pattern !== "string") return file.endsWith(".verse") && isBelow(file, inContent(pattern.baseUri.fsPath));
            if (pattern === "**/*Assets.digest.verse") return file.endsWith("Assets.digest.verse");
            return file.split("/").slice(0, -1).includes(pattern.split("/")[1]);
        };
        return Object.keys(files).filter(isFound).map(uriOf);
    });
}

/** Shows documents as open in the editor. */
export function showDocuments(...documents: vscode.TextDocument[]): void {
    Object.assign(vscode.workspace, { textDocuments: documents });
}

/** A file with unsaved text in the editor. */
export function unsavedDocument(file: string, text: string): vscode.TextDocument {
    return { uri: uriOf(file), version: 2, isDirty: true, getText: () => text } as unknown as vscode.TextDocument;
}

/** Takes the disk and the editor away again. */
export function clearFiles(): void {
    for (const read of [vscode.workspace.fs.readFile, vscode.workspace.fs.readDirectory]) {
        (read as unknown as jest.Mock).mockReset().mockRejectedValue(new Error("ENOENT"));
    }
    (vscode.workspace.findFiles as jest.Mock).mockReset().mockResolvedValue([]);
    showDocuments();
}
