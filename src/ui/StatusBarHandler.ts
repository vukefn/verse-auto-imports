import * as vscode from "vscode";
import { logger, activeResource, settingsFor } from "../utils";
import { AutoImportState, describeState, stateHover } from "./autoImportState";
import { QuickMenu } from "./QuickMenu";
import { SnoozeControl, statusMenu } from "./statusMenu";

const STATUS_BAR_PRIORITY = 100;
const SNOOZE_INTERVAL_MS = 1000;
const MS_PER_MINUTE = 60000;
const STATUS_MESSAGE_DURATION_MS = 3000;
const ITEM_NAME = "Verse Auto Imports";
/** How long a snooze lasts, and how much the menu adds to a running one. */
export const SNOOZE_MINUTES = 5;

/** The minutes until `time`, rounded up so that a running snooze never shows zero. */
function minutesLeft(time: number): number {
    return Math.ceil((time - Date.now()) / MS_PER_MINUTE);
}

/**
 * The extension's status bar item with its hover, the menu behind it, and the
 * snooze that suppresses auto-import for a few minutes at a time.
 */
export class StatusBarHandler {
    private statusBarItem: vscode.StatusBarItem;
    private snoozeEndTime: number | null = null;
    private snoozeInterval: NodeJS.Timeout | null = null;
    private readonly listeners: vscode.Disposable[];
    private readonly snoozeEnded = new vscode.EventEmitter<void>();
    /** Fires when a snooze runs out or is cancelled, also when turning auto import on cancels it. */
    readonly onDidEndSnooze = this.snoozeEnded.event;
    private menu: QuickMenu | null = null;
    /** The state that the hover shows. */
    private shownState: string | null = null;

    constructor() {
        this.statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, STATUS_BAR_PRIORITY);
        // Must be the id that CommandsHandler registers.
        this.statusBarItem.command = "verseAutoImports.showStatusMenu";
        this.statusBarItem.name = ITEM_NAME;

        this.updateDisplay();
        this.statusBarItem.show();

        this.listeners = [
            vscode.workspace.onDidChangeConfiguration((event) => {
                if (!event.affectsConfiguration("verseAutoImports")) {
                    return;
                }
                // A snooze does not touch the setting, so auto import comes on
                // only when the user asks for imports now. Off must keep the
                // snooze, which also holds for the other folders.
                if (this.turnsAutoImportOn(event)) {
                    this.cancelSnoozeSilently();
                }
                this.updateDisplay();
                this.menu?.refresh();
            }),
            // The setting can differ between the folders of a workspace.
            vscode.window.onDidChangeActiveTextEditor(() => {
                this.updateDisplay();
                this.menu?.refresh();
            }),
        ];
    }

    /**
     * Whether a snooze suppresses auto imports now. It does not change the
     * autoImport setting, so a caller has to ask for both.
     */
    isSnoozeActive(): boolean {
        return this.snoozeEndTime !== null && Date.now() < this.snoozeEndTime;
    }

    /**
     * Whether a settings change turns auto import on for the file in front of the
     * user, or for a folder when there is none, as in the Settings editor.
     */
    private turnsAutoImportOn(event: vscode.ConfigurationChangeEvent): boolean {
        const active = activeResource();
        const folders = vscode.workspace.workspaceFolders ?? [];
        // Without a resource the event also answers for a change in any folder,
        // and the setting for the workspace, so the two would not match.
        const resources = active || folders.length === 0 ? [active] : folders.map(({ uri }) => uri);
        return resources.some((resource) => event.affectsConfiguration("verseAutoImports.general.autoImport", resource) && settingsFor(resource).get<boolean>("general.autoImport", true));
    }

    /** The state for the file in front of the user. An off setting wins over a snooze, which it makes pointless. */
    private getState(): AutoImportState {
        if (!settingsFor(activeResource()).get<boolean>("general.autoImport", true)) {
            return { kind: "off" };
        }
        return this.snoozeEndTime !== null && this.isSnoozeActive() ? { kind: "snoozed", until: this.snoozeEndTime } : { kind: "on" };
    }

    updateDisplay(): void {
        const state = this.getState();
        // The icon id comes from contributes.icons in package.json.
        const text = state.kind === "snoozed" ? `$(verse-imports-icon) ${minutesLeft(state.until)} min` : "$(verse-imports-icon)";
        // VS Code closes an open hover at each write to the item, also when the
        // tooltip stays the same, because it compares isTrusted by reference.
        // So the item is written only when it changes, and counts in minutes.
        if (text !== this.statusBarItem.text) {
            this.statusBarItem.text = text;
        }

        const description = describeState(state);
        if (description !== this.shownState) {
            this.shownState = description;
            this.statusBarItem.tooltip = stateHover(state);
            this.statusBarItem.accessibilityInformation = { label: `${ITEM_NAME}: ${description}` };
            this.menu?.refresh();
        }
    }

    /** Opens the menu, which follows the state and the settings until it closes. */
    showMenu(): void {
        const snooze: SnoozeControl = {
            snoozeMinutes: SNOOZE_MINUTES,
            getState: () => this.getState(),
            startSnooze: () => this.startSnooze(SNOOZE_MINUTES),
            extendSnooze: () => this.extendSnooze(SNOOZE_MINUTES),
            cancelSnooze: () => this.cancelSnooze(),
        };
        this.menu?.dispose();
        this.menu = new QuickMenu(statusMenu(snooze));
        this.menu.show();
    }

    /**
     * Suppresses auto imports for a number of minutes, restarting the snooze if
     * one is already running.
     */
    startSnooze(minutes: number): void {
        logger.debug("StatusBarHandler", `Starting snooze for ${minutes} minutes`);

        // A second start must not leave the first interval running.
        this.clearSnoozeState();

        // The end time is the whole state, in memory only, so no snooze can outlive
        // the extension host.
        this.snoozeEndTime = Date.now() + minutes * MS_PER_MINUTE;

        this.snoozeInterval = setInterval(() => {
            if (this.snoozeEndTime && Date.now() >= this.snoozeEndTime) {
                this.endSnooze();
            } else {
                this.updateDisplay();
            }
        }, SNOOZE_INTERVAL_MS);

        this.updateDisplay();

        vscode.window.setStatusBarMessage(`Auto imports snoozed for ${minutes} minutes`, STATUS_MESSAGE_DURATION_MS);
    }

    private extendSnooze(minutes: number): void {
        if (this.snoozeEndTime === null || !this.isSnoozeActive()) return;

        logger.debug("StatusBarHandler", `Extending snooze by ${minutes} minutes`);
        this.snoozeEndTime += minutes * MS_PER_MINUTE;
        this.updateDisplay();

        vscode.window.setStatusBarMessage(`Snooze extended by ${minutes} minutes`, STATUS_MESSAGE_DURATION_MS);
    }

    /** Clears a snooze that is over, and tells the listeners if there was one. */
    private finishSnooze(): void {
        const wasSnoozed = this.snoozeEndTime !== null;
        this.clearSnoozeState();
        if (wasSnoozed) {
            this.snoozeEnded.fire();
        }
    }

    private clearSnoozeState(): void {
        this.snoozeEndTime = null;
        if (this.snoozeInterval) {
            clearInterval(this.snoozeInterval);
            this.snoozeInterval = null;
        }
    }

    /** Ends the snooze at the request of the user, and says so. */
    cancelSnooze(): void {
        logger.debug("StatusBarHandler", "Cancelling snooze");
        this.finishSnooze();

        this.updateDisplay();
        vscode.window.setStatusBarMessage("Auto imports resumed", STATUS_MESSAGE_DURATION_MS);
    }

    /** Ends the snooze without a message, for a user who has just turned auto import on. */
    private cancelSnoozeSilently(): void {
        if (this.snoozeEndTime === null) {
            return;
        }

        this.finishSnooze();
        logger.debug("StatusBarHandler", "Snooze cancelled because the user turned auto import on");
    }

    private endSnooze(): void {
        logger.debug("StatusBarHandler", "Snooze timer expired");
        this.finishSnooze();

        this.updateDisplay();
        if (this.getState().kind === "on") {
            vscode.window.setStatusBarMessage("Auto imports resumed automatically", STATUS_MESSAGE_DURATION_MS);
        }
    }

    /** Stops the countdown interval and releases the status bar item and the listeners. */
    dispose(): void {
        if (this.snoozeInterval) {
            clearInterval(this.snoozeInterval);
        }
        this.listeners.forEach((listener) => listener.dispose());
        this.snoozeEnded.dispose();
        this.menu?.dispose();
        this.statusBarItem.dispose();
    }
}
