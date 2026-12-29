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
 * A list that stays open while the user switches options in it.
 *
 * It lives until it is hidden: by Escape, by a row that closes it, or by a
 * click elsewhere.
 */
export class QuickMenu {
    /**
     * The quick pick of the current page, or null while the menu is closed.
     *
     * Each page has its own, because VS Code reports a choice as a row number.
     * One that is still on its way when the rows of a shared quick pick change
     * would run the row that has this number on the new page.
     */
    private quickPick: vscode.QuickPick<MenuRow | vscode.QuickPickItem> | null = null;
    /** The page behind the current one, with the row that opened the current one. Null on the main page. */
    private parent: { page: MenuPage; key: string } | null = null;
    private rendered = "";
    /** Choices run one after another, because two quick ones on the same toggle would both read the old value. */
    private pending: Promise<void> = Promise.resolve();

    constructor(private page: MenuPage) {}

    show(): void {
        this.openPage(this.page, this.page.initialKey?.());
    }

    /** Shows the current state, with the same row still selected. Does nothing when no row changed. */
    refresh(): void {
        this.render(keyOf(this.quickPick?.activeItems[0]), true);
    }

    dispose(): void {
        this.quickPick?.hide();
    }

    private openPage(page: MenuPage, selectedKey?: string): void {
        const previous = this.quickPick;
        const quickPick = vscode.window.createQuickPick<MenuRow | vscode.QuickPickItem>();
        this.page = page;
        this.quickPick = quickPick;

        quickPick.title = page.title;
        quickPick.buttons = this.parent ? [vscode.QuickInputButtons.Back] : [];
        quickPick.onDidAccept(() => this.accept(quickPick));
        quickPick.onDidTriggerButton((button) => {
            if (button === vscode.QuickInputButtons.Back && this.quickPick === quickPick) {
                this.goBack();
            }
        });
        quickPick.onDidHide(() => {
            // The next page hides this one too, and the menu is then still open.
            if (this.quickPick === quickPick) {
                this.quickPick = null;
            }
            quickPick.dispose();
        });

        this.rendered = "";
        this.render(selectedKey, false);
        quickPick.show();
        previous?.dispose();
    }

    private goBack(): void {
        const parent = this.parent;
        if (parent) {
            this.parent = null;
            this.openPage(parent.page, parent.key);
        }
    }

    private accept(quickPick: vscode.QuickPick<MenuRow | vscode.QuickPickItem>): void {
        // Enter with a filter that matches no row also comes here, and
        // selectedItems then still holds the row of the last choice.
        if (this.quickPick !== quickPick || quickPick.activeItems.length === 0) {
            return;
        }
        const row = quickPick.selectedItems[0] ?? quickPick.activeItems[0];
        if (!("key" in row)) {
            return;
        }
        this.pending = this.pending.then(() => this.choose(row, quickPick));
        if (row.closes) {
            quickPick.hide();
        }
    }

    /**
     * Does what the row says. The choice may have waited for an earlier one, so
     * its action always runs, but it changes the page only while the menu still
     * shows the quick pick it was made in.
     */
    private async choose(row: MenuRow, quickPick: vscode.QuickPick<MenuRow | vscode.QuickPickItem>): Promise<void> {
        if (row.opens) {
            if (this.quickPick === quickPick) {
                this.parent = { page: this.page, key: row.key };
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

        if (this.quickPick === quickPick && this.parent) {
            this.goBack();
        } else {
            this.refresh();
        }
    }

    private render(selectedKey: string | undefined, keepScrollPosition: boolean): void {
        const quickPick = this.quickPick;
        if (!quickPick) {
            return;
        }
        const rows = this.page.rows();
        const rendered = JSON.stringify(rows);
        if (rendered === this.rendered) {
            return;
        }
        this.rendered = rendered;

        const selected = findRow(rows, selectedKey, quickPick.items);
        // VS Code sends all changes of one turn together, so the last value of a
        // property is the one that holds for the new rows.
        quickPick.keepScrollPosition = keepScrollPosition;
        quickPick.items = rows;
        if (selected) {
            quickPick.activeItems = [selected];
        }
    }
}

/**
 * The row with `key`, or when it is gone the nearest one that was above it in
 * `shown`. VS Code selects the first row without this, and the next Enter would
 * then run an action that the user did not go to. No row without a key, because
 * then the filter matches none.
 */
function findRow(rows: ReadonlyArray<MenuRow | vscode.QuickPickItem>, key: string | undefined, shown: ReadonlyArray<MenuRow | vscode.QuickPickItem>): MenuRow | vscode.QuickPickItem | undefined {
    if (key === undefined) {
        return undefined;
    }
    const shownKeys = shown.map(keyOf);
    const candidates = [key, ...shownKeys.slice(0, Math.max(0, shownKeys.indexOf(key))).reverse()];
    for (const candidate of candidates) {
        const row = candidate !== undefined && rows.find((other) => keyOf(other) === candidate);
        if (row) {
            return row;
        }
    }
    return undefined;
}

function keyOf(row: MenuRow | vscode.QuickPickItem | undefined): string | undefined {
    return row && "key" in row ? row.key : undefined;
}
