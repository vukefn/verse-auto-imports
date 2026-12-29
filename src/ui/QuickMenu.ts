import * as vscode from "vscode";
import { logger } from "../utils";

/** A row that the user can choose. */
export interface MenuRow extends vscode.QuickPickItem {
    /** Identifies the row on its page across a refresh, when its label can change. */
    key: string;
    /** Runs on each choice, so it must read the current state and not one from when the row was built. */
    run?: () => void | Promise<void>;
    /** The page that a choice opens. */
    opens?: MenuPage;
    /** Closes the menu before `run`, for an action that needs the editor or shows something else. */
    closes?: boolean;
}

/** One list of the menu. A page that a row opens gets a back button, and a choice on it goes back. */
export interface MenuPage {
    title: string;
    /** Builds the rows from the current state. Called again at each refresh. */
    rows(): Array<MenuRow | vscode.QuickPickItem>;
    /** The key of the row that is selected when the page opens. The first row without it. */
    initialKey?(): string;
}

/**
 * A quick pick that stays open while the user switches options in it.
 *
 * It lives until it is hidden: by Escape, by a row that closes it, or by a
 * click elsewhere.
 */
export class QuickMenu {
    private readonly quickPick = vscode.window.createQuickPick<MenuRow | vscode.QuickPickItem>();
    /** The page behind the current one, with the row that opened the current one. Null on the main page. */
    private parent: { page: MenuPage; key: string } | null = null;
    private rendered = "";
    private hidden = false;
    /** Choices run one after another, because two quick ones on the same toggle would both read the old value. */
    private pending: Promise<void> = Promise.resolve();

    constructor(private page: MenuPage) {
        this.quickPick.onDidAccept(() => {
            // Enter with a filter that matches no row also comes here, and
            // selectedItems then still holds the row of the last choice.
            if (this.quickPick.activeItems.length === 0) {
                return;
            }
            const row = this.quickPick.selectedItems[0] ?? this.quickPick.activeItems[0];
            if (row && "key" in row) {
                const page = this.page;
                this.pending = this.pending.then(() => this.choose(row, page));
                if (row.closes) {
                    this.quickPick.hide();
                }
            }
        });
        this.quickPick.onDidTriggerButton((button) => {
            if (button === vscode.QuickInputButtons.Back) {
                this.goBack();
            }
        });
        this.quickPick.onDidHide(() => {
            this.hidden = true;
            this.quickPick.dispose();
        });
    }

    show(): void {
        this.openPage(this.page, this.page.initialKey?.());
        this.quickPick.show();
    }

    /** Shows the current state, with the same row still selected. Does nothing when no row changed. */
    refresh(): void {
        this.render(keyOf(this.quickPick.activeItems[0]), true);
    }

    dispose(): void {
        this.quickPick.hide();
    }

    /**
     * Does what the row says. The choice may have waited for an earlier one, so
     * its action always runs, but it changes the page only while the menu still
     * shows the page it was made on.
     */
    private async choose(row: MenuRow, page: MenuPage): Promise<void> {
        const isCurrent = () => !this.hidden && this.page === page;

        if (row.opens) {
            if (isCurrent()) {
                this.parent = { page, key: row.key };
                this.openPage(row.opens, row.opens.initialKey?.());
            }
            return;
        }

        try {
            await row.run?.();
        } catch (error) {
            logger.error("QuickMenu", `Menu action failed: ${error}`);
            vscode.window.showErrorMessage(`Action failed: ${error instanceof Error ? error.message : String(error)}`);
            this.refresh();
            return;
        }

        if (isCurrent() && this.parent) {
            this.goBack();
        } else {
            this.refresh();
        }
    }

    private goBack(): void {
        const parent = this.parent;
        if (parent) {
            this.parent = null;
            this.openPage(parent.page, parent.key);
        }
    }

    private openPage(page: MenuPage, selectedKey?: string): void {
        this.page = page;
        this.quickPick.title = page.title;
        this.quickPick.buttons = this.parent ? [vscode.QuickInputButtons.Back] : [];
        this.quickPick.value = "";
        this.render(selectedKey, false);
    }

    private render(selectedKey: string | undefined, keepScrollPosition: boolean): void {
        if (this.hidden) {
            return;
        }
        const rows = this.page.rows();
        const rendered = JSON.stringify([this.page.title, rows]);
        if (rendered === this.rendered) {
            return;
        }
        this.rendered = rendered;

        const selected = this.findRow(rows, selectedKey);
        // VS Code sends all changes of one turn together, so the last value of a
        // property is the one that holds for the new rows.
        this.quickPick.keepScrollPosition = keepScrollPosition;
        this.quickPick.items = rows;
        if (selected) {
            this.quickPick.activeItems = [selected];
        }
    }

    /**
     * The row with `key`, or when it is gone the nearest one that was above it.
     * VS Code selects the first row without this, and the next Enter would then
     * run an action that the user did not go to. No row without a key, because
     * then the filter matches none.
     */
    private findRow(rows: ReadonlyArray<MenuRow | vscode.QuickPickItem>, key: string | undefined): MenuRow | vscode.QuickPickItem | undefined {
        if (key === undefined) {
            return undefined;
        }
        const shownKeys = this.quickPick.items.map(keyOf);
        const candidates = [key, ...shownKeys.slice(0, Math.max(0, shownKeys.indexOf(key))).reverse()];
        for (const candidate of candidates) {
            const row = candidate !== undefined && rows.find((other) => keyOf(other) === candidate);
            if (row) {
                return row;
            }
        }
        return undefined;
    }
}

function keyOf(row: MenuRow | vscode.QuickPickItem | undefined): string | undefined {
    return row && "key" in row ? row.key : undefined;
}
