/**
 * The one case rule for comparing names that the filesystem resolves. Never use it
 * for module names, which the Verse compiler compares byte-exact.
 */

/**
 * Whether this platform's filesystem treats two spellings of one name as the same
 * entry. Read at call time, so that a test can set the platform.
 */
export function fileSystemFoldsCase(): boolean {
    return process.platform === "win32";
}

/**
 * Whether two path segments name the same directory entry under the platform's case
 * rule. The fold is the one of `path.win32.relative`, so the two agree.
 */
export function sameFsSegment(a: string, b: string): boolean {
    return fileSystemFoldsCase() ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Whether two paths address the same file under the platform's case rule, with
 * either separator. `.` and `..` are not resolved.
 */
export function sameFsPath(a: string, b: string): boolean {
    const normalize = (candidate: string): string => candidate.replace(/\\/g, "/");
    return fileSystemFoldsCase() ? normalize(a).toLowerCase() === normalize(b).toLowerCase() : normalize(a) === normalize(b);
}
