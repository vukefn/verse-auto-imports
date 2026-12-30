import * as vscode from "vscode";
import { activeResource, logger, readSetting, settingsFor, writeSetting } from "../utils";
import { ACTION_LABELS, AutoImportState, describeState, ICONS, SETTINGS_COMMAND, SETTINGS_QUERY } from "./autoImportState";
import { MenuPage, MenuRow } from "./QuickMenu";

/** What the menu reads and changes that is not a setting. */
export interface SnoozeControl {
    getState(): AutoImportState;
    startSnooze(): void;
    extendSnooze(): void;
    cancelSnooze(): void;
    /** How long a snooze lasts, and how much an extension adds, in minutes. */
    readonly snoozeMinutes: number;
}

/** A setting with a few named values, which the menu shows on a page of its own. */
interface Choice {
    title: string;
    setting: string;
    fallback: string;
    options: Array<{ value: string; label: string; description?: string }>;
}

const IMPORT_GROUPING: Choice = {
    title: "Import Grouping",
    setting: "behavior.importGrouping",
    fallback: "none",
    options: [
        { value: "none", label: "None" },
        { value: "digestFirst", label: "Digest First", description: "Verse.org, Fortnite.com, UnrealEngine.com" },
        { value: "localFirst", label: "Local First", description: "Your project" },
    ],
};

const HINT_VISIBILITY: Choice = {
    title: "Hint Visibility",
    setting: "pathConversion.inlayHintVisibility",
    fallback: "currentLine",
    options: [
        { value: "currentLine", label: "Current Line" },
        { value: "always", label: "Always" },
    ],
};

/** The menu that a click on the status bar item opens. */
export function statusMenu(snooze: SnoozeControl): MenuPage {
    return {
        title: "Verse Auto Imports",
        rows: () => {
            const config = settingsFor(activeResource());
            return [
                closingRow("$(file-code)", "Optimize Imports", command("verseAutoImports.optimizeImports")),

                separator("General"),
                ...autoImportRows(snooze),

                separator("Import Behavior"),
                toggleRow("Preserve Import Locations", config.get<boolean>("behavior.preserveImportLocations", true), command("verseAutoImports.togglePreserveLocations")),
                toggleRow("Sort Imports Alphabetically", config.get<boolean>("behavior.sortImportsAlphabetically", true), toggleSortImports),
                toggleRow("Dot Syntax", config.get<string>("behavior.importSyntax", "curly") === "dot", command("verseAutoImports.toggleImportSyntax"), "using. /Path"),
                choiceRow("$(list-unordered)", IMPORT_GROUPING),

                separator("Path Conversion"),
                toggleRow("Path Conversion Hints", readSetting("pathConversion.enableInlayHints", true, activeResource()), command("verseAutoImports.togglePathConversionHints")),
                choiceRow("$(eye)", HINT_VISIBILITY),
                closingRow("$(arrow-swap)", "Use Absolute Paths for All", command("verseAutoImports.convertAllToAbsolutePath")),
                closingRow("$(arrow-swap)", "Use Relative Paths for All", command("verseAutoImports.convertAllToRelativePath")),

                separator("Utilities"),
                closingRow("$(output)", "View Output Logs", () => logger.showUserChannel()),
                closingRow("$(export)", "Export Debug Logs", command("verseAutoImports.exportDebugLogs")),
                closingRow(ICONS.settings, ACTION_LABELS.settings, command(SETTINGS_COMMAND, SETTINGS_QUERY)),
            ];
        },
    };
}

function autoImportRows(snooze: SnoozeControl): MenuRow[] {
    const state = snooze.getState();
    const autoImport = toggleRow("Auto Import", state.kind !== "off", command("verseAutoImports.toggleAutoImport"));

    switch (state.kind) {
        case "off":
            return [autoImport];
        case "on":
            return [autoImport, { key: "snooze", label: `${ICONS.snooze} ${ACTION_LABELS.snooze}`, description: `${snooze.snoozeMinutes} minutes`, run: () => snooze.startSnooze() }];
        case "snoozed":
            return [
                { ...autoImport, description: capitalize(describeState(state)) },
                // In the place of the Snooze row, so a second Enter undoes the first.
                { key: "cancelSnooze", label: `${ICONS.cancelSnooze} ${ACTION_LABELS.cancelSnooze}`, run: () => snooze.cancelSnooze() },
                { key: "extendSnooze", label: `$(add) Add ${snooze.snoozeMinutes} Minutes`, run: () => snooze.extendSnooze() },
            ];
    }
}

/** No registered command backs this setting. */
async function toggleSortImports(): Promise<void> {
    const resource = activeResource();
    const sortImports = !settingsFor(resource).get<boolean>("behavior.sortImportsAlphabetically", true);
    await writeSetting("behavior.sortImportsAlphabetically", sortImports, resource);
    logger.debug("StatusMenu", `Sort imports alphabetically toggled: ${sortImports}`);
}

function capitalize(text: string): string {
    return text.charAt(0).toUpperCase() + text.slice(1);
}

function separator(label: string): vscode.QuickPickItem {
    return { label, kind: vscode.QuickPickItemKind.Separator };
}

function command(id: string, ...args: unknown[]): () => Promise<void> {
    return async () => {
        await vscode.commands.executeCommand(id, ...args);
    };
}

/**
 * An option that is on or off. The description repeats the state in words,
 * because a screen reader speaks the name of the icon and not its meaning.
 */
function toggleRow(label: string, enabled: boolean, run: MenuRow["run"], detail?: string): MenuRow {
    return { key: label, label: stateLabel(label, enabled), description: joinWords(enabled ? "On" : "Off", detail), run };
}

function stateLabel(label: string, enabled: boolean): string {
    return `${enabled ? ICONS.on : ICONS.off} ${label}`;
}

function joinWords(...words: Array<string | undefined>): string {
    return words.filter(Boolean).join(", ");
}

function closingRow(icon: string, label: string, run: MenuRow["run"]): MenuRow {
    return { key: label, label: `${icon} ${label}`, run, closes: true };
}

function choiceRow(icon: string, choice: Choice): MenuRow {
    const current = choice.options.find((option) => option.value === currentValue(choice));
    return {
        key: choice.title,
        label: `${icon} ${choice.title}`,
        description: `${current?.label ?? currentValue(choice)} $(chevron-right)`,
        opens: choicePage(choice),
    };
}

function choicePage(choice: Choice): MenuPage {
    return {
        title: choice.title,
        initialKey: () => currentValue(choice),
        rows: () =>
            choice.options.map(({ value, label, description }) => {
                const selected = value === currentValue(choice);
                return {
                    key: value,
                    label: stateLabel(label, selected),
                    description: joinWords(selected ? "Selected" : undefined, description),
                    run: async () => {
                        await writeSetting(choice.setting, value, activeResource());
                        logger.debug("StatusMenu", `${choice.setting} changed to: ${value}`);
                    },
                };
            }),
    };
}

function currentValue(choice: Choice): string {
    return readSetting(choice.setting, choice.fallback, activeResource());
}
