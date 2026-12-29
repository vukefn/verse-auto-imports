import * as vscode from "vscode";

/** Whether auto import runs for the file in front of the user, and until when a snooze holds it back. */
export type AutoImportState = { kind: "on" } | { kind: "off" } | { kind: "snoozed"; until: number };

/** The icon of each meaning that the hover and the menu both show. */
export const ICONS = {
    on: "$(pass-filled)",
    off: "$(circle-large-outline)",
    snooze: "$(clock)",
    cancelSnooze: "$(play)",
    settings: "$(settings-gear)",
} as const;

/** The name of each action that the hover and the menu both offer. */
export const ACTION_LABELS = {
    snooze: "Snooze",
    cancelSnooze: "Cancel Snooze",
    settings: "Open Settings",
} as const;

/** The VS Code command that opens the settings editor. Its argument is a search text. */
export const SETTINGS_COMMAND = "workbench.action.openSettings";
/** The search text that lists only the settings of this extension. */
export const SETTINGS_QUERY = "verseAutoImports";

const STATE_ICONS: Record<AutoImportState["kind"], string> = { on: ICONS.on, off: ICONS.off, snoozed: ICONS.snooze };

interface HoverLink {
    label: string;
    command: string;
    args?: unknown[];
}

const SETTINGS_LINK: HoverLink = { label: `${ICONS.settings} ${ACTION_LABELS.settings}`, command: SETTINGS_COMMAND, args: [SETTINGS_QUERY] };

/**
 * The state in a few words, such as "on" or "snoozed until 14:35".
 *
 * A snooze gives its end as a clock time in the user's own format, so the text
 * stays the same while the snooze runs.
 */
export function describeState(state: AutoImportState): string {
    if (state.kind !== "snoozed") {
        return state.kind;
    }
    const clockTime = new Date(state.until).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    return `snoozed until ${clockTime}`;
}

/** The hover of the status bar item: the state, and the actions that fit it. */
export function stateHover(state: AutoImportState): vscode.MarkdownString {
    const links = [...stateLinks(state), SETTINGS_LINK];
    const hover = new vscode.MarkdownString(`${STATE_ICONS[state.kind]} Auto Import is ${describeState(state)}\n\n${links.map(renderLink).join("&nbsp;&nbsp;&nbsp;")}`, true);
    hover.isTrusted = { enabledCommands: links.map((link) => link.command) };
    return hover;
}

function stateLinks(state: AutoImportState): HoverLink[] {
    switch (state.kind) {
        case "on":
            return [{ label: `${ICONS.snooze} ${ACTION_LABELS.snooze}`, command: "verseAutoImports.snoozeAutoImport" }];
        case "snoozed":
            return [{ label: `${ICONS.cancelSnooze} ${ACTION_LABELS.cancelSnooze}`, command: "verseAutoImports.cancelSnooze" }];
        case "off":
            return [{ label: `${ICONS.on} Turn On`, command: "verseAutoImports.toggleAutoImport" }];
    }
}

function renderLink({ label, command, args }: HoverLink): string {
    const query = args ? `?${encodeURIComponent(JSON.stringify(args))}` : "";
    return `[${label}](command:${command}${query})`;
}
