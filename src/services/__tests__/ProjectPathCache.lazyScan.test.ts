import * as vscode from "vscode";
import { ProjectPathCache } from "../ProjectPathCache";
import { PROJECT_CACHE_VERSION, SerializedProjectPathCache } from "../../types";

/**
 * A project scan opens every .verse file as a document, and each open document
 * costs the Verse language server work, so the scan belongs to the first
 * lookup that needs it rather than to activation.
 */
describe("ProjectPathCache scan timing", () => {
    const WORKSPACE_ROOT = "C:/Project";
    const CACHE_KEY = "projectPathTree";
    const SCANNED = { location: "/Systems", sourceFile: "Content/Systems/scanned.verse" };
    const STORED = { location: "/Stored", sourceFile: "Content/Stored/stored.verse" };

    const STORED_CACHE: SerializedProjectPathCache = {
        version: PROJECT_CACHE_VERSION,
        projectVersePath: "/mygame@fortnite.com/mygame",
        projectName: "mygame",
        generatedAt: 1,
        nodes: [{ name: "Inventory", fullPath: "Inventory", type: "module", isPublic: true, sourceFile: STORED.sourceFile }],
    };

    /** Minimal in-memory stand-in for vscode.Memento (workspaceState). */
    class FakeMemento {
        private readonly store: Map<string, unknown> = new Map();

        get<T>(key: string): T | undefined {
            return this.store.get(key) as T | undefined;
        }

        async update(key: string, value: unknown): Promise<void> {
            if (value === undefined) {
                this.store.delete(key);
            } else {
                this.store.set(key, value);
            }
        }
    }

    /** `nameGate` parks getProjectName, which is what a load from storage awaits. */
    class FakeProjectPathHandler {
        nameGate: Promise<void> = Promise.resolve();
        private listener: () => void = () => {};

        readonly onDidChangeProject = (listener: () => void) => {
            this.listener = listener;
            return { dispose: jest.fn() };
        };

        fireProjectChanged(): void {
            this.listener();
        }

        async getProjectName(): Promise<string | null> {
            await this.nameGate;
            return "mygame";
        }

        async getProjectVersePath(): Promise<string | null> {
            return "/mygame@fortnite.com/mygame";
        }

        async getRootPluginName(): Promise<string | null> {
            return null;
        }

        async getProjectFileDirectory(): Promise<string | null> {
            return null;
        }
    }

    type CacheParams = ConstructorParameters<typeof ProjectPathCache>;

    const findFiles = vscode.workspace.findFiles as jest.Mock;
    const openTextDocument = vscode.workspace.openTextDocument as jest.Mock;
    const asRelativePath = vscode.workspace.asRelativePath as jest.Mock;
    const stat = vscode.workspace.fs.stat as jest.Mock;
    const withProgress = vscode.window.withProgress as unknown as jest.Mock;

    let storage: FakeMemento;
    let handler: FakeProjectPathHandler;
    let cache: ProjectPathCache;
    let originalAsRelativePath: ((...args: unknown[]) => unknown) | undefined;

    /** workspaceFolders is readonly in the real typings; the mock is writable. */
    const setWorkspaceFolders = (folders: unknown): void => {
        (vscode.workspace as unknown as { workspaceFolders: unknown }).workspaceFolders = folders;
    };

    /** Parks getProjectName until the returned function is called. */
    const gateProjectName = (): (() => void) => {
        let release: () => void = () => {};
        handler.nameGate = new Promise<void>((resolve) => {
            release = resolve;
        });
        return () => release();
    };

    /** Parks the next openTextDocument, with the file already read, until `finish` is called. */
    const parkScan = (): { started: Promise<void>; finish: () => void } => {
        let finish: () => void = () => {};
        const started = new Promise<void>((scanStarted) => {
            openTextDocument.mockImplementationOnce(() => {
                scanStarted();
                return new Promise((resolve) => {
                    finish = () => resolve({ getText: () => "Inventory<public> := module{}\n" });
                });
            });
        });
        return { started, finish: () => finish() };
    };

    beforeEach(() => {
        jest.clearAllMocks();
        setWorkspaceFolders([{ uri: { fsPath: WORKSPACE_ROOT }, name: "Project", index: 0 }]);

        findFiles.mockResolvedValue([vscode.Uri.file(`${WORKSPACE_ROOT}/${SCANNED.sourceFile}`)]);
        openTextDocument.mockResolvedValue({ getText: () => "Inventory<public> := module{}\n" });
        originalAsRelativePath = asRelativePath.getMockImplementation();
        asRelativePath.mockImplementation((uri: { fsPath: string }) => uri.fsPath.slice(WORKSPACE_ROOT.length + 1));
        stat.mockImplementation(async (uri: { fsPath: string }) => {
            if (uri.fsPath.replace(/\\/g, "/") !== `${WORKSPACE_ROOT}/Content`) throw new Error("ENOENT");
            return { type: vscode.FileType.Directory };
        });

        storage = new FakeMemento();
        handler = new FakeProjectPathHandler();
        cache = new ProjectPathCache({ workspaceState: storage } as unknown as CacheParams[0], { appendLine: jest.fn() } as unknown as CacheParams[1], handler as unknown as CacheParams[2]);
    });

    afterEach(() => {
        setWorkspaceFolders(undefined);
        findFiles.mockResolvedValue([]);
        openTextDocument.mockResolvedValue({ getText: () => "" });
        asRelativePath.mockReset();
        if (originalAsRelativePath) {
            asRelativePath.mockImplementation(originalAsRelativePath);
        }
        stat.mockReset();
        stat.mockRejectedValue(new Error("ENOENT"));
    });

    it("opens no project file until a lookup needs the cache", async () => {
        await cache.initialize();

        expect(findFiles).not.toHaveBeenCalled();
        expect(openTextDocument).not.toHaveBeenCalled();
    });

    it("scans once, on the first lookup, and shows progress in the status bar", async () => {
        await cache.initialize();

        expect(await cache.lookupModuleLocations("Inventory")).toEqual([SCANNED]);
        expect(await cache.lookupModuleLocations("Inventory")).toEqual([SCANNED]);

        expect(findFiles).toHaveBeenCalledTimes(1);
        expect(withProgress).toHaveBeenCalledTimes(1);
        expect(withProgress.mock.calls[0][0]).toMatchObject({ location: vscode.ProgressLocation.Window });
    });

    it("scans once for lookups that overlap", async () => {
        const results = await Promise.all([cache.lookupModuleLocations("Inventory"), cache.lookupModuleLocations("Inventory")]);

        expect(results).toEqual([[SCANNED], [SCANNED]]);
        expect(findFiles).toHaveBeenCalledTimes(1);
    });

    it("waits for a stored cache that is still loading instead of scanning", async () => {
        await storage.update(CACHE_KEY, STORED_CACHE);
        const release = gateProjectName();

        const initialized = cache.initialize();
        const lookup = cache.lookupModuleLocations("Inventory");
        release();
        await initialized;

        expect(await lookup).toEqual([STORED]);
        expect(findFiles).not.toHaveBeenCalled();
    });

    it("drops both copies on a project change and scans at the next lookup", async () => {
        await storage.update(CACHE_KEY, STORED_CACHE);
        await cache.initialize();
        cache.setupFileWatchers();

        handler.fireProjectChanged();

        expect(cache.getStats().loaded).toBe(false);
        expect(storage.get(CACHE_KEY)).toBeUndefined();
        expect(findFiles).not.toHaveBeenCalled();

        expect(await cache.lookupModuleLocations("Inventory")).toEqual([SCANNED]);
    });

    it("scans again for a lookup whose scan a clear overtook", async () => {
        let finishScan: (files: vscode.Uri[]) => void = () => {};
        let scanStarted: () => void = () => {};
        const started = new Promise<void>((resolve) => {
            scanStarted = resolve;
        });
        findFiles.mockImplementationOnce(() => {
            scanStarted();
            return new Promise((resolve) => {
                finishScan = resolve;
            });
        });

        const lookup = cache.lookupModuleLocations("Inventory");
        await started;
        await cache.clearAll();
        finishScan([]);

        expect(await lookup).toEqual([SCANNED]);
        expect(findFiles).toHaveBeenCalledTimes(2);
    });

    it("applies a file change that came in during the scan", async () => {
        const scan = parkScan();
        const lookup = cache.lookupModuleLocations("Inventory");
        await scan.started;

        openTextDocument.mockResolvedValue({ getText: () => "Shop<public> := module{}\n" });
        const update = cache.invalidateFiles([SCANNED.sourceFile]);
        scan.finish();
        await lookup;
        await update;

        expect(await cache.lookupModuleLocations("Inventory")).toEqual([]);
        expect(await cache.lookupModuleLocations("Shop")).toEqual([SCANNED]);
    });

    it("applies a file delete that came in during the scan", async () => {
        const createWatcher = jest.spyOn(vscode.workspace, "createFileSystemWatcher");
        let fireDelete: (uri: vscode.Uri) => void = () => {};
        createWatcher.mockReturnValueOnce({
            onDidChange: jest.fn(),
            onDidCreate: jest.fn(),
            onDidDelete: (listener: (uri: vscode.Uri) => void) => {
                fireDelete = listener;
            },
            dispose: jest.fn(),
        } as unknown as vscode.FileSystemWatcher);
        cache.setupFileWatchers();
        const scan = parkScan();
        const lookup = cache.lookupModuleLocations("Inventory");
        await scan.started;

        fireDelete(vscode.Uri.file(`${WORKSPACE_ROOT}/${SCANNED.sourceFile}`));
        scan.finish();
        await lookup;

        expect(await cache.lookupModuleLocations("Inventory")).toEqual([]);
        expect(storage.get<SerializedProjectPathCache>(CACHE_KEY)?.nodes).toEqual([]);
    });

    it("does not scan again when the teardown overtakes the scan", async () => {
        const watchers = cache.setupFileWatchers();
        const scan = parkScan();
        const lookup = cache.lookupModuleLocations("Inventory");
        await scan.started;

        watchers.dispose();
        scan.finish();

        expect(await lookup).toEqual([]);
        expect(findFiles).toHaveBeenCalledTimes(1);
    });

    it("drops a stored cache that belongs to another project", async () => {
        await storage.update(CACHE_KEY, { ...STORED_CACHE, projectName: "OtherProject" });

        await cache.initialize();

        expect(cache.getStats().loaded).toBe(false);
        expect(storage.get(CACHE_KEY)).toBeUndefined();
    });

    it("discards a load from storage that a clear overtook", async () => {
        await storage.update(CACHE_KEY, STORED_CACHE);
        const release = gateProjectName();

        const initialized = cache.initialize();
        await cache.clearAll();
        release();
        await initialized;

        expect(cache.getStats().loaded).toBe(false);
    });
});
