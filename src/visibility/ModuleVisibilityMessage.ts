/**
 * Reads the two Verse paths out of the one compiler message that a `<public>`
 * module declaration fixes. No VS Code dependencies.
 */

/**
 * The compiler adds this sentence to error 3593 only for an internal module, the
 * one case that a `<public>` declaration fixes. The `<public>` before it is not in
 * the pattern, because only some builds put it in backticks.
 */
const INTERNAL_MODULE_HELP = /to make it accessible from other modules within your project/;

/**
 * The inaccessible module, written as a parenthesized parent path followed by
 * the module's own name: "`(/vukefn@fortnite.com/MyGame/Gadgets:)Tools`".
 */
const TARGET_QUALIFIED = /`\((\/[^:)]+):\)([A-Za-z_][A-Za-z0-9_]*(?:'[^']*')?)`/;

/**
 * The referencing scope: the second backticked path, introduced by "from" and a
 * word for its kind, such as module or class.
 */
const IMPORTER_PATH = /\bfrom\s+\w+\s+`(\/[^`]+)`/;

/** An inaccessible-module diagnostic, reduced to the two paths that decide the fix. */
export interface ModuleVisibilityRequest {
    /** Absolute Verse path of the module that must become public. */
    targetPath: string;

    /** Absolute Verse path of the scope that failed to reach it. */
    importerPath: string;

    /** Final segment of `targetPath`, for the quick fix title. */
    moduleName: string;
}

/**
 * The request a compiler message describes, or null when the message is not an
 * internal-module access error.
 */
export function parseModuleVisibilityMessage(message: string): ModuleVisibilityRequest | null {
    if (!INTERNAL_MODULE_HELP.test(message)) {
        return null;
    }

    const target = message.match(TARGET_QUALIFIED);
    const importer = message.match(IMPORTER_PATH);
    if (!target || !importer) {
        return null;
    }

    const [, parentPath, moduleName] = target;

    return {
        targetPath: `${parentPath}/${moduleName}`,
        importerPath: importer[1],
        moduleName,
    };
}
