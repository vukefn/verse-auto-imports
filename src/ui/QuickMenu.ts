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
    /** The pages behind the current one, each with the row that led away from it. */
    private readonly history: Array<{ page: MenuPage; key: string }> = [];
    private rendered = "";
    private hidden = false;
    /** Choices run one after another, because two quick ones on the same toggle would both read the old value. */
    private pending: Promise<void> = Promise.resolve();

    constructor(private page: MenuPage) {
        this.quickPick.matchOnDescription = true;
        this.quickPick.onDidAccept(() => {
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
        const active = this.quickPick.activeItems[0];
        this.render(active && "key" in active ? active.key : undefined);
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
                this.history.push({ page, key: row.key });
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

        if (isCurrent() && this.history.length > 0) {
            this.goBack();
        } else {
            this.refresh();
        }
    }

    private goBack(): void {
        const previous = this.history.pop();
        if (previous) {
            this.openPage(previous.page, previous.key);
        }
    }

    private openPage(page: MenuPage, selectedKey?: string): void {
        this.page = page;
        this.quickPick.title = page.title;
        this.quickPick.buttons = this.history.length > 0 ? [vscode.QuickInputButtons.Back] : [];
        this.quickPick.value = "";
        this.quickPick.keepScrollPosition = false;
        this.render(selectedKey);
        this.quickPick.keepScrollPosition = true;
    }

    private render(selectedKey?: string): void {
        if (this.hidden) {
            return;
        }
        const rows = this.page.rows();
        const rendered = JSON.stringify([this.page.title, rows]);
        if (rendered === this.rendered) {
            return;
        }
        this.rendered = rendered;

        this.quickPick.items = rows;
        const selected = rows.find((row) => "key" in row && row.key === selectedKey);
        if (selected) {
            this.quickPick.activeItems = [selected];
        }
    }
}
