import * as vscode from "vscode";
import { logger, settingsFor } from "../utils";
import { ProjectPathHandler } from "../project";
import { findContentRoot, toContentRelativeDir } from "../services/contentRoot";
import { sameFsPath } from "../services/pathCasing";
import { appendDeclarationBlock, buildDeclarationBlock, nestDeclarationEdit } from "./definitionsContent";
import { findExplicitModuleDeclarations } from "./moduleDeclarations";
import { ModuleVisibilityRequest } from "./ModuleVisibilityMessage";
import { planVisibility, toContentSegments } from "./ModuleVisibilityPlanner";
import { FoundDeclaration, resolveVisibility, SpecifierEdit, VisibilityConflict } from "./visibilityResolution";

/** The Content folder that anchors every module path. */
const CONTENT_FOLDER = "Content";

/** Files read at a time while scanning for existing declarations. */
const SCAN_CONCURRENCY = 8;

type Refusal = { reason: string };

/** The version recorded for a file that did not exist when it was read. */
const ABSENT = -1;

/** A scanned file, and the exact text every offset taken from it addresses. */
interface ScannedFile {
    uri: vscode.Uri;
    text: string;
    version: number;
}

/**
 * A file as it stood when its text was read, so that a later change is caught
 * before anything is written. `version` is ABSENT for a file that did not exist.
 */
interface Snapshot {
    uri: vscode.Uri;
    version: number;
}

/**
 * A project file the scan could not open. It must stop the request: it can hold a
 * declaration that a new one would contradict.
 */
interface UnreadableFile {
    unreadable: vscode.Uri;
}

/**
 * Applies the `<public>` declarations that make an internal module reachable. The
 * whole project is scanned first, because two parts of a module that disagree do
 * not compile.
 */
export class ModuleVisibilityWriter {
    constructor(private readonly projectPathHandler: ProjectPathHandler) {}

    /**
     * Offers the `<public>` declarations that make the requested module reachable
     * in the refactor preview, and reports what came back. One conflict refuses the
     * whole request, see resolveVisibility.
     *
     * @param sourceUri the document whose diagnostic asked for this, which picks
     * the workspace folder. The first folder serves when it is absent, outside
     * every folder, or in a folder without a Content root.
     */
    async makeModulePublic(request: ModuleVisibilityRequest, sourceUri?: vscode.Uri): Promise<void> {
        const outcome = await this.buildEdit(request, sourceUri);

        if ("reason" in outcome) {
            logger.warn("ModuleVisibilityWriter", `Cannot publicize ${request.targetPath}: ${outcome.reason}`);
            vscode.window.showWarningMessage(`Verse Auto Imports: ${outcome.reason}`);
            return;
        }

        // As late as possible: a change between this check and applyEdit goes
        // unnoticed.
        const drifted = await this.findDrift(outcome.snapshots);
        if (drifted) {
            const name = vscode.workspace.asRelativePath(drifted, false);
            logger.warn("ModuleVisibilityWriter", `Stale scan for ${request.targetPath}: ${drifted.toString()} changed`);
            vscode.window.showWarningMessage(`Verse Auto Imports: '${name}' changed while the project was scanned, so nothing was written. Run the fix again.`);
            return;
        }

        // isRefactoring does not open the preview. The needsConfirmation metadata
        // of the entries does.
        const applied = await vscode.workspace.applyEdit(outcome.edit, { isRefactoring: true });
        if (!applied) {
            // A cancelled preview, an empty selection and a failed apply all arrive
            // as false, so the message cannot say which it was.
            logger.info("ModuleVisibilityWriter", `Nothing written for ${request.targetPath}: the preview was cancelled or empty, or the edit failed`);
            vscode.window.setStatusBarMessage(`No changes were written for '${request.moduleName}'`, 3000);
            return;
        }

        // The user can apply a part of the preview, so the summary is what was
        // offered and not what was written.
        logger.info("ModuleVisibilityWriter", `Applied the previewed changes for ${request.targetPath}`, { intended: outcome.summary });
        vscode.window.setStatusBarMessage(`Applied the previewed changes for '${request.moduleName}'`, 3000);
    }

    /**
     * The single edit that satisfies a request, with the state of every file it was
     * computed from, or why there is none.
     */
    private async buildEdit(request: ModuleVisibilityRequest, sourceUri?: vscode.Uri): Promise<{ edit: vscode.WorkspaceEdit; summary: string; snapshots: Snapshot[] } | Refusal> {
        // The target's path is a Verse path, which gives no folder. The requesting
        // document is in the same project.
        const requestedFolder = sourceUri ? vscode.workspace.getWorkspaceFolder(sourceUri) : undefined;
        const firstFolder = vscode.workspace.workspaceFolders?.[0];
        if (!requestedFolder && !firstFolder) {
            return { reason: "no workspace folder is open." };
        }

        // A workspace can hold a folder without a Content root, such as notes, so a
        // document there falls back to the project's own folder.
        const located = (await this.locateContentRoot(requestedFolder)) ?? (await this.locateContentRoot(firstFolder));
        if (!located) {
            return { reason: `no '${CONTENT_FOLDER}' folder was found in the workspace, so there is nowhere to declare the module.` };
        }
        const { workspaceFolder, contentRoot } = located;

        // Read for the folder that won above, which can be another one than that of
        // the requesting document.
        const projectVersePath = await this.projectPathHandler.getProjectVersePath(workspaceFolder.uri);
        if (!projectVersePath) {
            return { reason: "no .uefnproject file was found, so module paths cannot be resolved." };
        }

        const targetSegments = toContentSegments(request.targetPath, projectVersePath);
        const importerSegments = toContentSegments(request.importerPath, projectVersePath);
        if (!targetSegments || !importerSegments) {
            return { reason: `'${request.targetPath}' is outside the project '${projectVersePath}'.` };
        }

        const { prefix, segments } = planVisibility(targetSegments, importerSegments);
        if (segments.length === 0) {
            return { reason: `'${request.moduleName}' is already reachable from the importing module.` };
        }

        const configuredDefinitionsUri = this.definitionsUri(contentRoot);
        if (!configuredDefinitionsUri) {
            return { reason: "verseAutoImports.moduleVisibility.definitionsFileName must be a plain file name ending in .verse." };
        }

        // The reachable prefix is looked up too, because the written chain nests
        // through it.
        const scan = await this.findDeclarations(contentRoot, [...prefix, ...segments.map((segment) => segment.name)], configuredDefinitionsUri);
        if ("unreadable" in scan) {
            return { reason: `'${vscode.workspace.asRelativePath(scan.unreadable, false)}' could not be read, so whether it declares part of '${request.moduleName}' is unknown.` };
        }

        // VS Code keeps two spellings of one Windows file as two documents. The
        // edits of the scan use the spelling on disk, so this one must too, or one
        // applyEdit writes the file twice.
        const definitionsUri = scan.definitionsOnDisk ?? configuredDefinitionsUri;
        const definitionsKey = definitionsUri.toString();

        const { declarations, scanned } = scan;
        const resolved = resolveVisibility(prefix, segments, declarations, definitionsKey);

        if (resolved.conflicts.length > 0) {
            return { reason: refusalForConflicts(request.moduleName, resolved.conflicts) };
        }

        if (resolved.edits.length === 0 && resolved.chain.length === 0) {
            return { reason: `'${request.moduleName}' is already declared public.` };
        }

        const edit = new vscode.WorkspaceEdit();

        // needsConfirmation is what opens the preview, and an entry without it is
        // applied unseen. The shared label puts all entries under one node.
        const confirm = (description: string): vscode.WorkspaceEditEntryMetadata => ({
            needsConfirmation: true,
            label: `Make module '${request.moduleName}' public`,
            description,
        });

        // Every scanned file, because the text of each one was part of the
        // decision.
        const snapshots: Snapshot[] = [...scanned.values()].map((file) => ({ uri: file.uri, version: file.version }));

        // A specifier edit inside the definitions file would overlap the whole-file
        // replace below, which VS Code rejects, so it goes into the replaced text.
        const inDefinitions = resolved.chain.length > 0 ? resolved.edits.filter((specifierEdit) => specifierEdit.file === definitionsKey) : [];
        const elsewhere = resolved.edits.filter((specifierEdit) => !inDefinitions.includes(specifierEdit));

        this.addSpecifierEdits(edit, elsewhere, scanned, confirm);

        if (resolved.chain.length > 0) {
            const scannedDefinitions = scanned.get(definitionsKey);
            const definitions = scannedDefinitions ?? (await this.readDefinitions(definitionsUri));
            if (definitions === undefined) {
                return { reason: "the definitions file could not be read." };
            }
            if (!scannedDefinitions) {
                snapshots.push({ uri: definitionsUri, version: definitions.version });
            }

            const existing = definitions.text;
            let content: string;
            if (resolved.anchor) {
                const nested = nestDeclarationEdit(existing, resolved.anchor.declaration, resolved.chain);
                if (!nested) {
                    return { reason: `the definitions file declares '${resolved.anchor.path}' in a form the extension cannot extend. Declare '${request.moduleName}' inside it by hand.` };
                }
                // In one pass with the specifier rewrites, because every span
                // addresses the text as scanned.
                content = applySpecifierEdits(existing, [...inDefinitions, { file: definitionsKey, path: resolved.anchor.path, span: nested.span, text: nested.text }]);
            } else {
                content = appendDeclarationBlock(applySpecifierEdits(existing, inDefinitions), buildDeclarationBlock(resolved.chain));
            }

            // The module path and not the file name, which the preview already
            // shows on the node above.
            const metadata = confirm([...(resolved.anchor ? [resolved.anchor.path] : []), ...resolved.chain.map((segment) => segment.name)].join("/"));
            if (existing.length === 0 && !scannedDefinitions) {
                edit.createFile(definitionsUri, { ignoreIfExists: true }, metadata);
                edit.insert(definitionsUri, new vscode.Position(0, 0), content, metadata);
            } else {
                edit.replace(definitionsUri, new vscode.Range(new vscode.Position(0, 0), positionAt(existing, existing.length)), content, metadata);
            }
        }

        return { edit, summary: this.summarize(request.moduleName, resolved.edits, resolved.chain.length > 0), snapshots };
    }

    /**
     * The first file that changed since its text was read or that no longer opens,
     * or null when none did.
     *
     * The preview stays open after this check. VS Code itself refuses a stale edit
     * to an open document, but not a definitions file that is created meanwhile:
     * the block then goes to its start.
     */
    private async findDrift(snapshots: readonly Snapshot[]): Promise<vscode.Uri | null> {
        for (const snapshot of snapshots) {
            if (snapshot.version === ABSENT) {
                const created = await vscode.workspace.fs.stat(snapshot.uri).then(
                    () => true,
                    () => false,
                );
                if (created) {
                    return snapshot.uri;
                }
                continue;
            }

            const version = await vscode.workspace.openTextDocument(snapshot.uri).then(
                (document) => document.version,
                () => null,
            );
            if (version !== snapshot.version) {
                return snapshot.uri;
            }
        }

        return null;
    }

    private addSpecifierEdits(
        edit: vscode.WorkspaceEdit,
        specifierEdits: readonly SpecifierEdit[],
        scanned: ReadonlyMap<string, ScannedFile>,
        confirm: (description: string) => vscode.WorkspaceEditEntryMetadata,
    ): void {
        for (const specifierEdit of specifierEdits) {
            const file = scanned.get(specifierEdit.file);
            if (!file) {
                // Skipping the edit would apply only a part of the change.
                logger.error("ModuleVisibilityWriter", `No scanned text for ${specifierEdit.file}`);
                throw new Error(`ModuleVisibilityWriter: no scanned text for ${specifierEdit.file}`);
            }

            const metadata = confirm(specifierEdit.path);
            const { start, end } = specifierEdit.span;
            if (start === end) {
                edit.insert(file.uri, positionAt(file.text, start), specifierEdit.text, metadata);
            } else {
                edit.replace(file.uri, new vscode.Range(positionAt(file.text, start), positionAt(file.text, end)), specifierEdit.text, metadata);
            }
        }
    }

    /**
     * A folder paired with its Content root, or null when there is no folder or it
     * holds none. The root plugin is read for this folder, so that the fallback
     * cannot answer from another project.
     */
    private async locateContentRoot(folder: vscode.WorkspaceFolder | undefined): Promise<{ workspaceFolder: vscode.WorkspaceFolder; contentRoot: vscode.Uri } | null> {
        if (!folder) {
            return null;
        }

        const contentRoot = await findContentRoot(folder, await this.projectPathHandler.getRootPluginName(folder.uri), await this.projectPathHandler.getProjectFileDirectory(folder.uri));
        return contentRoot ? { workspaceFolder: folder, contentRoot } : null;
    }

    /**
     * The configured definitions file, at the Content root, or null when the
     * setting does not name one.
     *
     * Only a bare file name with the `.verse` suffix counts: a path could lead
     * outside Content, and the compiler does not read another suffix.
     */
    private definitionsUri(contentRoot: vscode.Uri): vscode.Uri | null {
        const fileName = settingsFor(contentRoot).get<string>("moduleVisibility.definitionsFileName", "_definitions.verse").trim();

        if (!/^[^\\/:*?"<>|]+\.verse$/.test(fileName)) {
            return null;
        }

        return vscode.Uri.joinPath(contentRoot, fileName);
    }

    /**
     * The definitions file's text and version, "" at ABSENT when it does not exist,
     * or undefined when it could not be read. Never treat undefined as empty: that
     * would discard what the file holds.
     */
    private async readDefinitions(uri: vscode.Uri): Promise<{ text: string; version: number } | undefined> {
        try {
            await vscode.workspace.fs.stat(uri);
        } catch {
            return { text: "", version: ABSENT };
        }

        try {
            const document = await vscode.workspace.openTextDocument(uri);
            return { text: document.getText(), version: document.version };
        } catch {
            return undefined;
        }
    }

    /**
     * Every explicit declaration of these module names in the project, bound to its
     * Content-relative path, with the text each was read from, or the first file
     * that could not be opened. A partial answer is no answer: a missed declaration
     * becomes a second one, which does not compile.
     *
     * @param definitionsUri the configured definitions file. Its spelling on disk
     * comes back as `definitionsOnDisk`, and its text is kept also when it declares
     * none of these modules, because the caller appends to it.
     */
    private async findDeclarations(
        contentRoot: vscode.Uri,
        names: readonly string[],
        definitionsUri: vscode.Uri,
    ): Promise<{ declarations: FoundDeclaration[]; scanned: Map<string, ScannedFile>; definitionsOnDisk: vscode.Uri | null } | UnreadableFile> {
        const verseFiles = await vscode.workspace.findFiles(new vscode.RelativePattern(contentRoot, "**/*.verse"), "**/*.digest.verse");
        const wanted = new Set(names);
        const declarations: FoundDeclaration[] = [];
        const scanned = new Map<string, ScannedFile>();

        // From the listing and not from the read results, which leave out a
        // definitions file without a module.
        let definitionsOnDisk: vscode.Uri | null = null;
        for (const file of verseFiles) {
            if (sameFsPath(file.fsPath, definitionsUri.fsPath)) {
                definitionsOnDisk = file;
                break;
            }
        }

        for (let i = 0; i < verseFiles.length; i += SCAN_CONCURRENCY) {
            const batch = await Promise.all(verseFiles.slice(i, i + SCAN_CONCURRENCY).map((file) => this.readDeclarations(file, contentRoot, wanted)));
            for (const result of batch) {
                if (!result) {
                    continue;
                }
                if ("unreadable" in result) {
                    logger.debug("ModuleVisibilityWriter", `Stopped the scan at unreadable file ${result.unreadable.toString()}`);
                    return result;
                }
                if (result.declarations.length > 0 || sameFsPath(result.file.uri.fsPath, definitionsUri.fsPath)) {
                    scanned.set(result.file.uri.toString(), result.file);
                    declarations.push(...result.declarations);
                }
            }
        }

        logger.debug("ModuleVisibilityWriter", `Scanned ${verseFiles.length} file(s), found ${declarations.length} matching declaration(s)`);
        return { declarations, scanned, definitionsOnDisk };
    }

    /**
     * The wanted declarations in one file, null when it holds none or sits outside
     * Content, or the file itself when it could not be opened. The outside-Content
     * test runs first, so that an unreadable file there cannot refuse the request.
     */
    private async readDeclarations(uri: vscode.Uri, contentRoot: vscode.Uri, wanted: ReadonlySet<string>): Promise<{ file: ScannedFile; declarations: FoundDeclaration[] } | UnreadableFile | null> {
        const directory = toContentRelativeDir(uri.fsPath, contentRoot.fsPath);
        if (directory === null) {
            return null;
        }

        const read = await vscode.workspace.openTextDocument(uri).then(
            (document) => ({ text: document.getText(), version: document.version }),
            () => null,
        );
        if (read === null) {
            return { unreadable: uri };
        }
        const { text } = read;
        if (!text.includes("module")) {
            return null;
        }

        const prefix = directory.length > 0 ? directory.split("/") : [];
        const declarations = findExplicitModuleDeclarations(text)
            .filter((declaration) => wanted.has(declaration.name))
            .map((declaration) => ({
                path: [...prefix, ...declaration.chain].join("/"),
                file: uri.toString(),
                declaration,
            }));

        return { file: { uri, text, version: read.version }, declarations };
    }

    /** What the edit would do, for the log. */
    private summarize(moduleName: string, edits: readonly SpecifierEdit[], wroteDefinitions: boolean): string {
        const rewritten = [...new Set(edits.map((edit) => edit.path))];

        if (rewritten.length > 0 && wroteDefinitions) {
            return `made '${moduleName}' public: declared ${rewritten.join(", ")} public in place and wrote the definitions file.`;
        }
        if (rewritten.length > 0) {
            return `made '${moduleName}' public by declaring ${rewritten.join(", ")} public in place.`;
        }
        return `made '${moduleName}' public in the definitions file.`;
    }
}

/** Why a request was refused, in one sentence that names what each conflicting module would need. */
function refusalForConflicts(moduleName: string, conflicts: readonly VisibilityConflict[]): string {
    const joined = (items: readonly string[]) => (items.length <= 2 ? items.join(" and ") : `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`);

    const listed = (reason: VisibilityConflict["reason"]) =>
        joined(
            conflicts
                .filter((conflict) => conflict.reason === reason)
                // A repeated declaration can have no specifier to name.
                .map((conflict) => (conflict.keyword ? `${conflict.path} (declared ${conflict.keyword})` : conflict.path)),
        );

    const widen = listed("widen");
    const nest = listed("nest");
    const repeat = listed("repeat");
    const clauses = [widen && `widening ${widen}`, nest && `declaring a module inside ${nest}`, repeat && `re-declaring ${repeat}`].filter(Boolean);

    return `making '${moduleName}' reachable would mean ${clauses.join("; ")}. Make the change by hand if that is intended.`;
}

/** The text with every specifier rewrite applied, last first so that earlier offsets stay valid. */
function applySpecifierEdits(text: string, edits: readonly SpecifierEdit[]): string {
    return [...edits].sort((a, b) => b.span.start - a.span.start).reduce((current, edit) => current.slice(0, edit.span.start) + edit.text + current.slice(edit.span.end), text);
}

/** The position an offset falls at in the text the offset was taken from. */
function positionAt(text: string, offset: number): vscode.Position {
    const before = text.slice(0, offset).split("\n");
    return new vscode.Position(before.length - 1, before[before.length - 1].length);
}
