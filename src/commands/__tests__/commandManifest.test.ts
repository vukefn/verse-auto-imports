import * as fs from "fs";
import * as path from "path";

// These commands need arguments that the Command Palette does not pass, so a
// commandPalette entry must hide each of them there.

interface CommandContribution {
    command: string;
    title: string;
}

interface MenuContribution {
    command: string;
    when?: string;
}

interface Manifest {
    contributes: {
        commands: CommandContribution[];
        menus?: { commandPalette?: MenuContribution[] };
    };
}

const ARGUMENT_REQUIRING_COMMANDS = [
    "verseAutoImports.convertToFullPath",
    "verseAutoImports.convertAllToFullPath",
    "verseAutoImports.convertToRelativePath",
    "verseAutoImports.convertAllToRelativePath",
];

const manifest: Manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "..", "package.json"), "utf8"));

const commandPalette = manifest.contributes.menus?.commandPalette ?? [];

/** A palette entry hides its command only with a "when" that never holds. */
function isHiddenFromPalette(command: string): boolean {
    return commandPalette.some((entry) => entry.command === command && entry.when === "false");
}

/** Commands that only a quick fix runs. A keyboard shortcut for one cannot work. */
const QUICK_FIX_COMMANDS = [
    "verseAutoImports.addSingleImport",
    "verseAutoImports.moveImportUp",
    "verseAutoImports.replaceWithQualifiedName",
    "verseAutoImports.organizeImportsInDocument",
    "verseAutoImports.makeModulePublic",
];

describe("package.json commandPalette contributions", () => {
    it.each(QUICK_FIX_COMMANDS)("does not contribute %s", (command) => {
        expect(manifest.contributes.commands.map((entry) => entry.command)).not.toContain(command);
    });

    it.each([
        ["verseAutoImports.optimizeImports", "editorLangId == verse"],
        ["verseAutoImports.captureDiagnosticsCorpus", "verseAutoImports.isDevelopment"],
    ])("shows %s only when %s", (command, when) => {
        expect(commandPalette.filter((entry) => entry.command === command)).toEqual([{ command, when }]);
    });

    it.each(ARGUMENT_REQUIRING_COMMANDS)("hides %s from the Command Palette", (command) => {
        expect(isHiddenFromPalette(command)).toBe(true);
    });

    it("hides no other command from the Command Palette", () => {
        const visible = manifest.contributes.commands.map((entry) => entry.command).filter((command) => !ARGUMENT_REQUIRING_COMMANDS.includes(command));

        for (const command of visible) {
            expect(isHiddenFromPalette(command)).toBe(false);
        }
    });

    it("declares no palette entry for a command that does not exist", () => {
        const declared = manifest.contributes.commands.map((entry) => entry.command);

        for (const entry of commandPalette) {
            expect(declared).toContain(entry.command);
        }
    });
});
