import * as path from "path";
import { sameFsSegment } from "../services/pathCasing";

const CONTENT_FOLDER = "Content";

/** The directory UEFN nests a project's plugins under, `<project>/Plugins/<Name>/Content`. */
const PLUGINS_FOLDER = "Plugins";

/** A project's own Verse path is its account and its name, as in `/vukefn@fortnite.com/MyGame`. */
export const PROJECT_PATH_LENGTH = 2;

const EPIC_ROOTS = ["Fortnite.com", "UnrealEngine.com", "Verse.org"];

/** An identifier, with the quoted suffix that lets a name hold spaces and punctuation; VerseGrammar.h's Ident. */
const IDENT = String.raw`[A-Za-z_][A-Za-z0-9_]*(?:'(?:(?!<#|#>|[\\{}"'])[ -~])*')?`;

const IDENT_SEGMENT = new RegExp(`^${IDENT}$`);

/**
 * A path's first segment as the parser lexes it: a Label, which admits `.` and
 * `-` and a leading digit, optionally followed by `@` and a second Label.
 * VerseGrammar.h's Path production; only the first segment admits any of these.
 */
const FIRST_SEGMENT_LABEL = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:@[A-Za-z0-9_][A-Za-z0-9_.-]*)?$/;

/** `(/scope/path:)Name`, the form in which the compiler names one definition. */
const QUALIFIED_NAME = String.raw`\((\/(?:[^()']|'[^']*')*):\)(${IDENT})`;

/** The parts of `text` between separators, where a separator inside a quoted name separates nothing. */
export function splitOutsideQuotes(text: string, separator: "/" | "." | ";"): { text: string; offset: number }[] {
    const parts: { text: string; offset: number }[] = [];
    let start = 0;
    let quoted = false;
    for (let i = 0; i <= text.length; i++) {
        if (text[i] === "'") {
            quoted = !quoted;
        } else if (i === text.length || (!quoted && text[i] === separator)) {
            if (i > start) parts.push({ text: text.slice(start, i), offset: start });
            start = i + 1;
        }
    }
    return parts;
}

/** The segments of an absolute Verse path. */
export function pathSegments(versePath: string): string[] {
    return splitOutsideQuotes(versePath, "/").map(({ text }) => text);
}

/** The last segment of an absolute Verse path, which is the name of the definition itself. */
export function nameInPath(versePath: string): string {
    return pathSegments(versePath).slice(-1)[0] ?? "";
}

/** The segments of a dotted reference without the spaces around them, each with its offset in the reference. */
export function referenceSegments(reference: string): { text: string; offset: number }[] {
    return splitOutsideQuotes(reference, ".").map(({ text, offset }) => ({ text: text.trim(), offset: offset + text.search(/\S|$/) }));
}

/** Whether the last segments of an absolute path are the ones that a relative reference names. */
export function endsInReference(path: string, reference: string): boolean {
    const names = referenceSegments(reference).map(({ text }) => text);
    const tail = pathSegments(path).slice(-names.length);
    return names.length === tail.length && names.every((name, i) => name === tail[i]);
}

/**
 * The absolute path of the definition that a hover text of the compiler shows,
 * or null when the text shows no definition of a module's scope.
 */
export function definitionPath(hoverText: string): string | null {
    const match = new RegExp(`^(?:\`\`\`\\w*\\s*)?${QUALIFIED_NAME}`).exec(hoverText.trim());
    return match ? `${match[1]}/${match[2]}` : null;
}

/** The absolute paths of the definitions that a compiler message names, in its order. */
export function definitionPathsIn(message: string): string[] {
    return [...new Set([...message.matchAll(new RegExp(QUALIFIED_NAME, "g"))].map(([, scope, name]) => `${scope}/${name}`))];
}

/**
 * The first segment of an absolute Verse path that the parser cannot lex, or
 * null when it can lex every segment.
 *
 * A folder answers to the filesystem's rules and not to the language's, so a
 * module below `2Player` or `My Mods` exists for the compiler while no `using`
 * can write its path.
 */
export function firstUnlexableSegment(versePath: string): string | null {
    const [first, ...rest] = pathSegments(versePath);
    if (first === undefined || !FIRST_SEGMENT_LABEL.test(first)) return first ?? versePath;
    return rest.find((segment) => !IDENT_SEGMENT.test(segment)) ?? null;
}

/** Upper-cases ASCII only, for the names that are matched against another spelling and not resolved. */
function foldAscii(segment: string): string {
    return segment.replace(/[a-z]/g, (character) => character.toUpperCase());
}

/**
 * How many leading segments two paths share.
 *
 * The first `projectSegmentCount` are compared without case: they name the
 * project, which the `.uefnproject` and the compiler can spell differently.
 * Every later one is a module name, and `Shop` and `shop` are two modules.
 */
function sharedSegmentCount(a: readonly string[], b: readonly string[], projectSegmentCount: number): number {
    let count = 0;
    while (count < a.length && count < b.length) {
        const same = count < projectSegmentCount ? foldAscii(a[count]) === foldAscii(b[count]) : a[count] === b[count];
        if (!same) break;
        count++;
    }
    return count;
}

/** Whether two absolute Verse paths name one module of the project at `projectVersePath`. */
export function namesSameModule(pathA: string, pathB: string, projectVersePath: string): boolean {
    const a = pathSegments(pathA);
    const b = pathSegments(pathB);
    return a.length === b.length && sharedSegmentCount(a, b, pathSegments(projectVersePath).length) === a.length;
}

/** Whether two absolute import paths name one module, of Epic or of any project. */
export function namesSameImportedModule(pathA: string, pathB: string): boolean {
    const projectPath = isEpicPath(pathB) ? "/" : `/${pathSegments(pathB).slice(0, PROJECT_PATH_LENGTH).join("/")}`;
    return namesSameModule(pathA, pathB, projectPath);
}

/** Whether an import path is an absolute one into Epic's modules, which live outside every project. */
export function isEpicPath(path: string): boolean {
    return path.startsWith("/") && EPIC_ROOTS.includes(pathSegments(path)[0]);
}

/** Whether `versePath` names the project at `projectVersePath` or a module in it. */
export function isInProject(versePath: string, projectVersePath: string): boolean {
    const project = pathSegments(projectVersePath);
    return sharedSegmentCount(pathSegments(versePath), project, project.length) === project.length;
}

/**
 * The dotted reference that names `versePath` from a scope, or null for the
 * project itself, which no scope of the project holds.
 *
 * A path that names the scope or a scope around it gives its bare last name,
 * which resolves because whatever holds the module holds the scope too.
 */
export function relativeReference(versePath: string, scopePath: string, projectVersePath: string): string | null {
    const segments = pathSegments(versePath);
    const projectSegmentCount = pathSegments(projectVersePath).length;
    if (segments.length <= projectSegmentCount) return null;

    const shared = sharedSegmentCount(segments, pathSegments(scopePath), projectSegmentCount);
    return segments.slice(Math.min(shared, segments.length - 1)).join(".");
}

/** The names of the folders from `folder` down to `target`, empty for the folder itself, or null when `target` is not in it. */
function segmentsBelow(folder: string, target: string): string[] | null {
    const relativePath = path.relative(folder, target);
    const segments = relativePath.split(/[\\/]/);

    // On Windows, path.relative returns a target on another drive as it is.
    if (segments[0] === ".." || path.isAbsolute(relativePath)) return null;
    return segments.filter((segment) => segment !== "");
}

/**
 * The shallowest Content folder around a file, and the directory of the file in
 * it, with forward slashes and `""` for the folder itself. A Content folder
 * below that one is an ordinary folder module. Null when the workspace folder
 * has none that the project's Verse path addresses: that is its own one and the
 * root plugin's, and another plugin has a path of its own.
 *
 * @param projectDirectory The folder of the `.uefnproject` file. The project itself can be in a folder called Plugins, so only one below this folder holds its plugins.
 * @param rootPluginName Null when it is not known.
 */
export function contentPlace(workspaceFolderPath: string, filePath: string, projectDirectory: string, rootPluginName: string | null): { contentFolder: string; directory: string } | null {
    const directories = segmentsBelow(workspaceFolderPath, filePath)?.slice(0, -1);
    if (!directories) return null;

    const isWorkspace = sameFsSegment(path.basename(workspaceFolderPath), CONTENT_FOLDER);
    const depth = isWorkspace ? 0 : directories.findIndex((segment) => sameFsSegment(segment, CONTENT_FOLDER)) + 1;
    if (!isWorkspace && depth === 0) return null;

    const contentFolder = path.join(workspaceFolderPath, ...directories.slice(0, depth));
    const inProject = segmentsBelow(projectDirectory, contentFolder);
    if (!inProject) return null;

    const [pluginsFolder, pluginName] = inProject.length < 3 ? [] : inProject.slice(-3);
    const isInPlugin = pluginsFolder !== undefined && foldAscii(pluginsFolder) === foldAscii(PLUGINS_FOLDER);
    const isOwn = isInPlugin && rootPluginName ? foldAscii(pluginName) === foldAscii(rootPluginName) : depth <= 1;
    return isOwn ? { contentFolder, directory: directories.slice(depth).join("/") } : null;
}
