import * as path from "path";
import { sameFsSegment } from "../services/pathCasing";

const CONTENT_FOLDER = "Content";

/** The directory UEFN nests a project's plugins under, `<project>/Plugins/<Name>/Content`. */
const PLUGINS_FOLDER = "Plugins";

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

/**
 * The shallowest Content folder around a file, and the directory of the file in
 * it, with forward slashes and `""` for the folder itself. A Content folder
 * below that one is an ordinary folder module. Null when there is none in the
 * workspace folder.
 */
export function contentPlace(workspaceFolderPath: string, filePath: string): { contentFolder: string; directory: string } | null {
    const relativeFilePath = path.relative(workspaceFolderPath, filePath).replace(/\\/g, "/");

    // On Windows, path.relative returns a target on another drive as it is.
    if (relativeFilePath === ".." || relativeFilePath.startsWith("../") || path.isAbsolute(relativeFilePath)) return null;

    const directories = relativeFilePath.split("/").slice(0, -1);
    if (sameFsSegment(path.basename(workspaceFolderPath), CONTENT_FOLDER)) return { contentFolder: workspaceFolderPath, directory: directories.join("/") };

    const rootIndex = directories.findIndex((segment) => sameFsSegment(segment, CONTENT_FOLDER));
    if (rootIndex < 0) return null;
    return { contentFolder: path.join(workspaceFolderPath, ...directories.slice(0, rootIndex + 1)), directory: directories.slice(rootIndex + 1).join("/") };
}

/**
 * Whether the project's Verse path addresses a Content folder: the one beside
 * the workspace's own files, or the root plugin's. Another plugin has a path of
 * its own.
 *
 * @param rootPluginName Null when it is not known, and then only a plugin's folder that is the workspace itself is taken.
 */
export function isProjectContent(contentFolder: string, workspaceFolderPath: string, rootPluginName: string | null): boolean {
    const pluginDirectory = path.dirname(contentFolder);
    if (path.relative(workspaceFolderPath, pluginDirectory) === "") return true;

    const isWorkspace = path.relative(workspaceFolderPath, contentFolder) === "";
    const isInPlugin = foldAscii(path.basename(path.dirname(pluginDirectory))) === foldAscii(PLUGINS_FOLDER);
    if (isWorkspace && (!isInPlugin || !rootPluginName)) return true;
    return isInPlugin && rootPluginName !== null && foldAscii(path.basename(pluginDirectory)) === foldAscii(rootPluginName);
}
