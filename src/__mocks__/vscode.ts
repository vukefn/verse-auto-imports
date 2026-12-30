class Position {
    constructor(
        public readonly line: number,
        public readonly character: number,
    ) {}
}

class Range {
    constructor(
        public readonly start: Position,
        public readonly end: Position,
    ) {}

    get isEmpty(): boolean {
        return this.start.line === this.end.line && this.start.character === this.end.character;
    }
}

class TextEdit {
    constructor(
        public readonly range: Range,
        public readonly newText: string,
    ) {}

    static insert(position: Position, newText: string): TextEdit {
        return new TextEdit(new Range(position, position), newText);
    }

    static delete(range: Range): TextEdit {
        return new TextEdit(range, "");
    }

    static replace(range: Range, newText: string): TextEdit {
        return new TextEdit(range, newText);
    }
}

interface Command {
    title: string;
    command: string;
    tooltip?: string;
    arguments?: unknown[];
}

class InlayHintLabelPart {
    command?: Command;

    constructor(public value: string) {}
}

class InlayHint {
    tooltip?: string | MarkdownString;
    paddingLeft?: boolean;

    constructor(
        public position: Position,
        public label: string | InlayHintLabelPart[],
    ) {}
}

/** Registers listeners and fires them synchronously, as VS Code's own does. */
class CancellationError extends Error {}

class EventEmitter<T> {
    private readonly listeners: ((value: T) => void)[] = [];

    readonly event = (listener: (value: T) => void): { dispose: () => void } => {
        this.listeners.push(listener);
        return {
            dispose: () => {
                const index = this.listeners.indexOf(listener);
                if (index !== -1) this.listeners.splice(index, 1);
            },
        };
    };

    fire(value: T): void {
        this.listeners.forEach((listener) => listener(value));
    }

    dispose(): void {
        this.listeners.length = 0;
    }
}

class MarkdownString {
    isTrusted?: boolean | { readonly enabledCommands: readonly string[] };

    constructor(
        public value = "",
        public supportThemeIcons = false,
    ) {}

    appendCodeblock(value: string, language = ""): this {
        this.value += `\n\`\`\`${language}\n${value}\n\`\`\`\n`;
        return this;
    }
}

const QuickInputButtons = {
    Back: { iconPath: "back" },
};

interface FakeQuickPickItem {
    label: string;
    description?: string;
    kind?: number;
}

/**
 * Stands in for the host side of a quick pick: a test drives it with `accept`,
 * `back` and `hide`. As in VS Code, new items make the first row active until
 * the extension sets another one.
 */
class FakeQuickPick {
    private static shown: FakeQuickPick | null = null;
    title: string | undefined;
    matchOnDescription = false;
    buttons: unknown[] = [];
    keepScrollPosition = false;
    activeItems: FakeQuickPickItem[] = [];
    selectedItems: FakeQuickPickItem[] = [];
    visible = false;
    private rows: FakeQuickPickItem[] = [];
    private searchText = "";
    private readonly accepted = new EventEmitter<void>();
    private readonly triggered = new EventEmitter<unknown>();
    private readonly hidden = new EventEmitter<void>();
    readonly onDidAccept = this.accepted.event;
    readonly onDidTriggerButton = this.triggered.event;
    readonly onDidHide = this.hidden.event;
    readonly dispose = jest.fn(() => this.hide());

    get value(): string {
        return this.searchText;
    }

    /** Selects the first row that the text finds, as VS Code does. */
    set value(text: string) {
        this.searchText = text;
        this.activeItems = this.found().slice(0, 1);
    }

    get items(): FakeQuickPickItem[] {
        return this.rows;
    }

    set items(rows: FakeQuickPickItem[]) {
        this.rows = rows;
        this.activeItems = this.found().slice(0, 1);
    }

    /** VS Code shows one quick pick at a time, so this hides the one before. */
    show(): void {
        const previous = FakeQuickPick.shown;
        FakeQuickPick.shown = this;
        this.visible = true;
        if (previous !== this) {
            previous?.hide();
        }
    }

    hide(): void {
        if (this.visible) {
            this.visible = false;
            if (FakeQuickPick.shown === this) {
                FakeQuickPick.shown = null;
            }
            this.hidden.fire();
        }
    }

    /** Chooses the row whose label contains `label`, and waits until its action is done. */
    async accept(label: string): Promise<void> {
        const row = this.rows.find((candidate) => candidate.label.includes(label));
        if (!row) {
            throw new Error(`No row "${label}" in: ${this.rows.map((candidate) => candidate.label).join(", ")}`);
        }
        this.activeItems = [row];
        await this.pressEnter();
    }

    /** The rows that the search text leaves in the list. */
    found(): FakeQuickPickItem[] {
        const texts = (row: FakeQuickPickItem) => [row.label.replace(/\$\([^)]*\)/g, ""), this.matchOnDescription ? (row.description ?? "") : ""];
        return this.rows.filter((row) => row.kind !== QuickPickItemKind.Separator && texts(row).some((text) => text.toLowerCase().includes(this.value.toLowerCase())));
    }

    /** Clicks the row. As in VS Code, a click on the row that is still the chosen one does nothing. */
    async click(label: string): Promise<void> {
        if (!this.selectedItems.some((row) => row.label.includes(label) && this.rows.includes(row))) {
            await this.accept(label);
        }
    }

    /** Chooses the active row. As in VS Code, `selectedItems` keeps the last choice when there is none. */
    async pressEnter(): Promise<void> {
        if (this.activeItems.length > 0) {
            this.selectedItems = [...this.activeItems];
        }
        this.accepted.fire();
        await flushPromises();
    }

    back(): void {
        this.triggered.fire(QuickInputButtons.Back);
    }
}

/** Runs every promise callback that is ready, also while a test fakes the timers. */
async function flushPromises(): Promise<void> {
    for (let turn = 0; turn < 20; turn++) {
        await Promise.resolve();
    }
}

interface WorkspaceEditEntryMetadata {
    needsConfirmation: boolean;
    label: string;
    description?: string;
}

interface RecordedEditOperation {
    kind: "insert" | "delete" | "replace" | "createFile";
    uri: unknown;
    position?: Position;
    range?: Range;
    text?: string;
    options?: { overwrite?: boolean; ignoreIfExists?: boolean };
    /** Carried because `needsConfirmation` is what opens the refactor preview. */
    metadata?: WorkspaceEditEntryMetadata;
}

/** Records edit operations so tests can assert on them. */
class WorkspaceEdit {
    readonly operations: RecordedEditOperation[] = [];

    insert(uri: unknown, position: Position, text: string, metadata?: WorkspaceEditEntryMetadata): void {
        this.operations.push({ kind: "insert", uri, position, text, metadata });
    }

    delete(uri: unknown, range: Range, metadata?: WorkspaceEditEntryMetadata): void {
        this.operations.push({ kind: "delete", uri, range, metadata });
    }

    replace(uri: unknown, range: Range, text: string, metadata?: WorkspaceEditEntryMetadata): void {
        this.operations.push({ kind: "replace", uri, range, text, metadata });
    }

    createFile(uri: unknown, options?: { overwrite?: boolean; ignoreIfExists?: boolean }, metadata?: WorkspaceEditEntryMetadata): void {
        this.operations.push({ kind: "createFile", uri, options, metadata });
    }

    /**
     * Real VS Code stores TextEdits whichever method built them, so each one is
     * recorded as the operation it is equivalent to - which keeps a set() and
     * the insert()/delete() calls it replaces indistinguishable to a test, as
     * they are to the editor. set() also *replaces* whatever was recorded for
     * that uri rather than adding to it, so an empty array clears it.
     */
    set(uri: unknown, edits: TextEdit[]): void {
        const remaining = this.operations.filter((operation) => String(operation.uri) !== String(uri));
        this.operations.length = 0;
        this.operations.push(...remaining);

        for (const edit of edits) {
            if (edit.newText.length === 0) {
                this.delete(uri, edit.range);
            } else if (edit.range.isEmpty) {
                this.insert(uri, edit.range.start, edit.newText);
            } else {
                this.replace(uri, edit.range, edit.newText);
            }
        }
    }

    /**
     * The text edits recorded here, grouped by uri as real VS Code returns
     * them: an insert is a TextEdit over the empty range at its position, and a
     * delete one with no text, which is how the editor stores both. A createFile
     * is not a text edit and does not appear.
     */
    entries(): [unknown, TextEdit[]][] {
        const byUri = new Map<string, { uri: unknown; edits: TextEdit[] }>();

        for (const operation of this.operations) {
            const textEdit = WorkspaceEdit.asTextEdit(operation);
            if (!textEdit) {
                continue;
            }

            const key = String(operation.uri);
            const entry = byUri.get(key) ?? { uri: operation.uri, edits: [] };
            entry.edits.push(textEdit);
            byUri.set(key, entry);
        }

        return [...byUri.values()].map(({ uri, edits }) => [uri, edits]);
    }

    private static asTextEdit(operation: RecordedEditOperation): TextEdit | null {
        switch (operation.kind) {
            case "insert":
                return new TextEdit(new Range(operation.position!, operation.position!), operation.text!);
            case "delete":
                return new TextEdit(operation.range!, "");
            case "replace":
                return new TextEdit(operation.range!, operation.text!);
            default:
                return null;
        }
    }
}

/**
 * Carries a toString() because production code keys per-document state on it. The
 * one of Object gives every document the same key, so a test for a collision would
 * pass without reason.
 */
class Uri {
    readonly scheme = "file";

    private constructor(public readonly fsPath: string) {}

    static file(fsPath: string): Uri {
        return new Uri(fsPath);
    }

    /** Reads back what toString() renders, and nothing else. */
    static parse(value: string): Uri {
        const path = decodeURIComponent(value.replace(/^file:\/\//, ""));
        return new Uri(/^\/[a-z]:/.test(path) ? path.slice(1).replace(/\//g, "\\") : path);
    }

    /**
     * Joins path segments onto a base URI. Segments are appended with the platform separator; ".." is not resolved, which real VS Code does.
     */
    static joinPath(base: { fsPath: string }, ...segments: string[]): Uri {
        const separator = base.fsPath.includes("\\") ? "\\" : "/";
        const joined = segments.map((segment) => segment.replace(/[\\/]/g, separator)).join(separator);
        return new Uri(`${base.fsPath.replace(/[\\/]+$/, "")}${separator}${joined}`);
    }

    /**
     * Renders the file URI the way VS Code does for the path shapes these tests
     * use: backslashes become forward slashes, and a Windows drive letter is
     * lowercased with its colon percent-encoded, so "C:\\a\\b.verse" becomes
     * "file:///c%3A/a/b.verse". It is not a general URI encoder - a UNC path, or
     * one holding "#", "?", a space or non-ASCII, would not match real VS Code
     * output.
     */
    toString(): string {
        const forwardSlashed = this.fsPath.replace(/\\/g, "/");
        const rooted = forwardSlashed.startsWith("/") ? forwardSlashed : `/${forwardSlashed}`;
        return `file://${rooted.replace(/^\/([A-Za-z]):/, (_match, drive: string) => `/${drive.toLowerCase()}%3A`)}`;
    }
}

class RelativePattern {
    constructor(
        public readonly base: unknown,
        public readonly pattern: string,
    ) {}

    get baseUri(): unknown {
        return (this.base as { uri?: unknown }).uri ?? this.base;
    }
}

class Disposable {
    constructor(private readonly callOnDispose: () => void) {}

    static from(...disposables: Array<{ dispose(): unknown }>): Disposable {
        return new Disposable(() => disposables.forEach((disposable) => disposable.dispose()));
    }

    dispose(): void {
        this.callOnDispose();
    }
}

type WatcherHandler = (uri: Uri) => void;

/**
 * Records the handlers a watcher registers so tests can fire file events and
 * assert on what the extension does with them.
 */
class FileSystemWatcher {
    readonly changeHandlers: WatcherHandler[] = [];
    readonly createHandlers: WatcherHandler[] = [];
    readonly deleteHandlers: WatcherHandler[] = [];
    disposed = false;

    constructor(public readonly globPattern: unknown) {}

    onDidChange(handler: WatcherHandler): { dispose: () => void } {
        this.changeHandlers.push(handler);
        return { dispose: () => {} };
    }

    onDidCreate(handler: WatcherHandler): { dispose: () => void } {
        this.createHandlers.push(handler);
        return { dispose: () => {} };
    }

    onDidDelete(handler: WatcherHandler): { dispose: () => void } {
        this.deleteHandlers.push(handler);
        return { dispose: () => {} };
    }

    dispose(): void {
        this.disposed = true;
    }

    fireChange(fsPath: string): void {
        this.changeHandlers.forEach((handler) => handler(Uri.file(fsPath)));
    }

    fireCreate(fsPath: string): void {
        this.createHandlers.forEach((handler) => handler(Uri.file(fsPath)));
    }

    fireDelete(fsPath: string): void {
        this.deleteHandlers.forEach((handler) => handler(Uri.file(fsPath)));
    }
}

const workspace = {
    // inspect() is part of the contract, not an extra: the write target is
    // derived from it, so a stub without it throws rather than answering.
    // Undefined is the honest default - it says no level overrides the key,
    // which is what an untouched test workspace looks like.
    getConfiguration: jest.fn().mockReturnValue({
        get: jest.fn().mockImplementation((_key: string, defaultValue?: unknown) => defaultValue),
        update: jest.fn().mockResolvedValue(undefined),
        inspect: jest.fn().mockReturnValue(undefined),
    }),
    // A fresh disposable per registration, as real VS Code returns. A single
    // shared one would make "every listener this class registered was
    // disposed" unassertable: one dispose() call would satisfy all of them.
    onDidChangeConfiguration: jest.fn().mockImplementation(() => ({ dispose: jest.fn() })),
    onDidChangeTextDocument: jest.fn().mockImplementation(() => ({ dispose: jest.fn() })),
    onDidOpenTextDocument: jest.fn().mockImplementation(() => ({ dispose: jest.fn() })),
    onDidCloseTextDocument: jest.fn().mockImplementation(() => ({ dispose: jest.fn() })),
    onDidSaveTextDocument: jest.fn().mockImplementation(() => ({ dispose: jest.fn() })),
    onWillSaveTextDocument: jest.fn().mockImplementation(() => ({ dispose: jest.fn() })),
    applyEdit: jest.fn().mockResolvedValue(true),
    workspaceFolders: undefined as { uri: { fsPath: string }; name: string; index: number }[] | undefined,
    // Set when a .code-workspace file is open, folder-only workspaces leave it
    // undefined - which is how the environment snapshot tells the two apart.
    workspaceFile: undefined as { fsPath: string } | undefined,
    findFiles: jest.fn().mockResolvedValue([]),
    /**
     * The workspace folder a URI sits in, matched on path prefix. Undefined for
     * a path under no folder, which is what production code reads as a file
     * outside the project - so a test wanting a folder must register it in
     * workspaceFolders rather than rely on a fallback.
     *
     * The innermost containing folder wins and a URI equal to a folder root
     * answers that folder, both as the real API documents. Nesting is compared
     * by the length of the NORMALIZED root, which orders folders correctly
     * precisely because a containing path is a prefix of what it contains -
     * comparing raw fsPath lengths instead would let a root's own separators
     * outweigh the nesting.
     *
     * Still case-sensitive, where real VS Code compares case-insensitively on
     * win32, so a test differing only in drive-letter case gets no folder.
     */
    getWorkspaceFolder: jest.fn().mockImplementation((target: { fsPath: string }) => {
        const normalize = (fsPath: string) => fsPath.replace(/\\/g, "/").replace(/\/+$/, "");
        const normalized = normalize(target.fsPath);

        return workspace.workspaceFolders
            ?.map((folder) => ({ folder, root: normalize(folder.uri.fsPath) }))
            .filter(({ root }) => normalized === root || normalized.startsWith(`${root}/`))
            .sort((a, b) => b.root.length - a.root.length)[0]?.folder;
    }),
    textDocuments: [],
    // Rejecting is the "no such file" answer, which is what production code
    // reads a missing file as. A resolving default would make an absent
    // definitions file look like an empty existing one.
    fs: {
        readFile: jest.fn().mockRejectedValue(new Error("ENOENT")),
        stat: jest.fn().mockRejectedValue(new Error("ENOENT")),
        writeFile: jest.fn().mockResolvedValue(undefined),
        readDirectory: jest.fn().mockRejectedValue(new Error("ENOENT")),
    },
    createFileSystemWatcher: jest.fn().mockImplementation((globPattern: unknown) => new FileSystemWatcher(globPattern)),
    // Empty by default so a test that only needs the scan to complete does not
    // have to stub it; tests that care about parse timing replace it. The
    // version is carried because callers compare it across two reads to detect
    // an edit made in between, and an undefined would compare equal to itself.
    openTextDocument: jest.fn().mockResolvedValue({ getText: () => "", version: 1 }),
    /**
     * Renders a path relative to the first workspace folder, forward-slashed, as
     * callers expect; anything outside it comes back
     * unchanged. Real VS Code relativizes against whichever folder contains the
     * path and honours the includeWorkspaceFolder argument, so a test covering
     * the multi-root UEFN workspace needs more than this.
     */
    asRelativePath: jest.fn().mockImplementation((target: { fsPath: string } | string) => {
        const fsPath = typeof target === "string" ? target : target.fsPath;
        const root = workspace.workspaceFolders?.[0]?.uri.fsPath;
        const normalized = fsPath.replace(/\\/g, "/");
        if (!root) {
            return normalized;
        }
        const normalizedRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
        return normalized.startsWith(`${normalizedRoot}/`) ? normalized.slice(normalizedRoot.length + 1) : normalized;
    }),
};

class TabInputText {
    constructor(readonly uri: unknown) {}
}

class TabInputTextDiff {
    constructor(
        readonly original: unknown,
        readonly modified: unknown,
    ) {}
}

const window = {
    // Settable: a test that needs open tabs assigns the groups.
    onDidChangeTextEditorSelection: jest.fn().mockImplementation(() => ({ dispose: jest.fn() })),
    onDidChangeActiveTextEditor: jest.fn().mockImplementation(() => ({ dispose: jest.fn() })),
    tabGroups: {
        all: [] as { tabs: { input: unknown }[] }[],
        onDidChangeTabs: jest.fn().mockImplementation(() => ({ dispose: jest.fn() })),
    },
    createOutputChannel: jest.fn().mockReturnValue({
        appendLine: jest.fn(),
        show: jest.fn(),
        clear: jest.fn(),
        dispose: jest.fn(),
    }),
    createStatusBarItem: jest.fn().mockImplementation(() => ({
        text: "",
        tooltip: "",
        command: "",
        name: "",
        color: undefined,
        backgroundColor: undefined,
        show: jest.fn(),
        hide: jest.fn(),
        dispose: jest.fn(),
    })),
    showInformationMessage: jest.fn(),
    showWarningMessage: jest.fn(),
    showErrorMessage: jest.fn(),
    showQuickPick: jest.fn(),
    createQuickPick: jest.fn().mockImplementation(() => new FakeQuickPick()),
    // Settable, like workspaceFolders. Command surfaces scope a setting to the
    // file in front of the user, so undefined here is the real "no editor
    // open" case rather than a gap - a test that needs one assigns it.
    activeTextEditor: undefined as { document: { uri: unknown } } | undefined,
    setStatusBarMessage: jest.fn(),
    /**
     * Runs the task straight away, as real VS Code does, so a command wrapped
     * in a progress notification is still observable from a test. The progress
     * and cancellation arguments are the minimum the callers read.
     */
    withProgress: jest
        .fn()
        .mockImplementation(<T>(_options: unknown, task: (progress: { report: () => void }, token: { isCancellationRequested: boolean }) => Thenable<T>) =>
            task({ report: () => {} }, { isCancellationRequested: false }),
        ),
};

const languages = {
    getDiagnostics: jest.fn().mockReturnValue([]),
    onDidChangeDiagnostics: jest.fn().mockImplementation(() => ({ dispose: jest.fn() })),
    registerCodeActionsProvider: jest.fn().mockImplementation(() => ({ dispose: jest.fn() })),
    registerInlayHintsProvider: jest.fn().mockImplementation(() => ({ dispose: jest.fn() })),
};

/**
 * registerCommand records the handler in its own mock.calls, which is how a
 * test gets at a command body: the extension keeps no registry of its own.
 */
const commands = {
    registerCommand: jest.fn().mockImplementation(() => ({ dispose: jest.fn() })),
    executeCommand: jest.fn().mockResolvedValue(undefined),
};

/** No extension is installed unless a test says so. */
const extensions = {
    getExtension: jest.fn().mockReturnValue(undefined),
};

const ProgressLocation = {
    SourceControl: 1,
    Window: 10,
    Notification: 15,
};

const DiagnosticSeverity = {
    Error: 0,
    Warning: 1,
    Information: 2,
    Hint: 3,
};

const SymbolKind = {
    Module: 1,
    Class: 4,
};

const StatusBarAlignment = {
    Left: 1,
    Right: 2,
};

const ExtensionMode = {
    Production: 1,
    Development: 2,
    Test: 3,
};

const ConfigurationTarget = {
    Global: 1,
    Workspace: 2,
    WorkspaceFolder: 3,
};

/** Only the member the menus use; a row without a kind is a normal item. */
const QuickPickItemKind = {
    Separator: -1,
};

const EndOfLine = {
    LF: 1,
    CRLF: 2,
};

const FileType = {
    Unknown: 0,
    File: 1,
    Directory: 2,
    SymbolicLink: 64,
};

/**
 * A code action kind, as vscode.CodeActionKind models one: a dotted string
 * that append() extends. Only the value matters to the providers; nothing
 * dispatches on identity, so plain string comparison is enough.
 */
class CodeActionKind {
    static readonly QuickFix = new CodeActionKind("quickfix");
    static readonly RefactorRewrite = new CodeActionKind("refactor.rewrite");
    static readonly Source = new CodeActionKind("source");
    // Built by append, as the real API builds it, so a provider that appends
    // the wrong sub-kind cannot agree with a mock that hardcoded the answer.
    static readonly SourceOrganizeImports = CodeActionKind.Source.append("organizeImports");

    constructor(public readonly value: string) {}

    append(parts: string): CodeActionKind {
        return new CodeActionKind(`${this.value}.${parts}`);
    }
}

class DataTransferItem {
    constructor(public readonly value: unknown) {}

    asString(): Promise<string> {
        return Promise.resolve(String(this.value));
    }
}

class CodeAction {
    isPreferred?: boolean;
    diagnostics?: unknown[];
    command?: Command;
    edit?: WorkspaceEdit;

    constructor(
        public title: string,
        public kind?: CodeActionKind,
    ) {}
}

/**
 * The host version, as vscode.version reports it. A fixed value: tests assert
 * that it reaches the log, never what it happens to be.
 */
const version = "1.85.0";

export {
    version,
    workspace,
    window,
    TabInputText,
    TabInputTextDiff,
    languages,
    commands,
    extensions,
    DiagnosticSeverity,
    SymbolKind,
    StatusBarAlignment,
    ConfigurationTarget,
    ExtensionMode,
    QuickPickItemKind,
    QuickInputButtons,
    FakeQuickPick,
    MarkdownString,
    ProgressLocation,
    EndOfLine,
    FileType,
    Position,
    Range,
    TextEdit,
    WorkspaceEdit,
    Uri,
    RelativePattern,
    Disposable,
    FileSystemWatcher,
    InlayHint,
    InlayHintLabelPart,
    CodeAction,
    CodeActionKind,
    DataTransferItem,
    CancellationError,
    EventEmitter,
};
