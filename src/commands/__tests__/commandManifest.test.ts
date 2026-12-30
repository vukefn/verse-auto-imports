import * as fs from "fs";
import * as path from "path";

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

const manifest: Manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "..", "package.json"), "utf8"));

const commandPalette = manifest.contributes.menus?.commandPalette ?? [];

/** Commands that need arguments, which neither the Command Palette nor a keyboard shortcut passes. */
const ARGUMENT_REQUIRING_COMMANDS = [
    "verseAutoImports.addSingleImport",
    "verseAutoImports.moveImportUp",
    "verseAutoImports.replaceWithQualifiedName",
    "verseAutoImports.organizeImportsInDocument",
    "verseAutoImports.makeModulePublic",
    "verseAutoImports.convertToAbsolutePath",
    "verseAutoImports.convertToRelativePath",
];

describe("package.json commandPalette contributions", () => {
    it.each(ARGUMENT_REQUIRING_COMMANDS)("does not contribute %s", (command) => {
        expect(manifest.contributes.commands.map((entry) => entry.command)).not.toContain(command);
    });

    it.each([
        ["verseAutoImports.optimizeImports", "editorLangId == verse"],
        ["verseAutoImports.convertAllToAbsolutePath", "editorLangId == verse"],
        ["verseAutoImports.convertAllToRelativePath", "editorLangId == verse"],
        ["verseAutoImports.captureDiagnosticsCorpus", "verseAutoImports.isDevelopment"],
    ])("shows %s only when %s", (command, when) => {
        expect(commandPalette.filter((entry) => entry.command === command)).toEqual([{ command, when }]);
    });

    it("hides no command from the Command Palette", () => {
        expect(commandPalette.filter(({ when }) => when === "false")).toEqual([]);
    });

    it("declares no palette entry for a command that does not exist", () => {
        const declared = manifest.contributes.commands.map((entry) => entry.command);

        for (const entry of commandPalette) {
            expect(declared).toContain(entry.command);
        }
    });
});
