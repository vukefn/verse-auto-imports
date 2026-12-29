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

type Row = MenuRow | vscode.QuickPickItem;

/** One list of the menu. A page that a row opens gets a back button, and a choice on it goes back. */
export interface MenuPage {
    title: string;
    /** Builds the rows from the current state. Called again at each refresh. */
    rows(): Row[];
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
     * The quick pick on the screen, or null while the menu is closed.
     *
     * Its rows never move: another page or another set of rows gets a new one.
     * VS Code reports a choice as a row number, and one that is still on its
     * way when the rows move would run the row that now has this number.
     */
    private quickPick: vscode.QuickPick<Row> | null = null;
    /** The page behind the current one, with the row that opened the current one. Null on the main page. */
    private parent: { page: MenuPage; key: string } | null = null;
    /** Choices run one after another, because two quick ones on the same toggle would both read the old value. */
    private pending: Promise<void> = Promise.resolve();

    constructor(private page: MenuPage) {}

    show(): void {
        this.openPage(this.page, this.page.initialKey?.());
    }

    /** Shows the current state, with the same row still selected. Does nothing when no row changed. */
    refresh(): void {
        const quickPick = this.quickPick;
        if (!quickPick) {
            return;
        }
        const rows = this.page.rows();
        const shown = quickPick.items;
        if (JSON.stringify(rows) === JSON.stringify(shown)) {
            return;
        }

        const active = quickPick.activeItems[0] as Row | undefined;
        const selected = active && rows.find((row) => keyOf(row) === keyOf(active));
        // A search can hide a row when its text changes, such as "off" for a
        // row that is now on. It ends then, so the user sees what they changed.
        // It stays for a change elsewhere, which can come while the user types,
        // and when it finds no row, so that the next Enter still does nothing.
        const endsSearch = quickPick.value !== "" && active !== undefined && JSON.stringify(selected) !== JSON.stringify(active);

        if (JSON.stringify(rows.map(keyOf)) !== JSON.stringify(shown.map(keyOf))) {
            this.openPage(this.page, active && nearestKey(rows, shown, keyOf(active)), endsSearch ? "" : quickPick.value);
            return;
        }
        if (endsSearch) {
            quickPick.value = "";
        }
        quickPick.keepScrollPosition = !endsSearch;
        quickPick.items = rows;
        if (selected) {
            quickPick.activeItems = [selected];
        }
    }

    dispose(): void {
        this.quickPick?.hide();
    }

    private openPage(page: MenuPage, selectedKey?: string, search = ""): void {
        const previous = this.quickPick;
        const quickPick = vscode.window.createQuickPick<Row>();
        this.page = page;
        this.quickPick = quickPick;

        quickPick.title = page.title;
        quickPick.buttons = this.parent ? [vscode.QuickInputButtons.Back] : [];
        quickPick.matchOnDescription = true;
        quickPick.onDidAccept(() => this.accept(quickPick));
        quickPick.onDidTriggerButton((button) => {
            if (button === vscode.QuickInputButtons.Back && this.quickPick === quickPick) {
                this.goBack();
            }
        });
        quickPick.onDidHide(() => {
            // The next quick pick hides this one too, and the menu is then still open.
            if (this.quickPick === quickPick) {
                this.quickPick = null;
            }
            quickPick.dispose();
        });

        const rows = page.rows();
        quickPick.items = rows;
        const selected = selectedKey === undefined ? undefined : rows.find((row) => keyOf(row) === selectedKey);
        if (selected) {
            quickPick.activeItems = [selected];
        }
        quickPick.show();
        if (search !== "") {
            // Not before show, which selects the text that is there, and the
            // next letter of the user would replace it. A search also selects
            // its first row, so the row comes after it again.
            quickPick.value = search;
            if (selected) {
                quickPick.activeItems = [selected];
            }
        }
        previous?.dispose();
    }

    private goBack(): void {
        const parent = this.parent;
        if (parent) {
            this.parent = null;
            this.openPage(parent.page, parent.key);
        }
    }

    private accept(quickPick: vscode.QuickPick<Row>): void {
        // Enter with a search that matches no row also comes here, and
        // selectedItems then still holds the row of the last choice.
        if (this.quickPick !== quickPick || quickPick.activeItems.length === 0) {
            return;
        }
        const row = quickPick.selectedItems[0] ?? quickPick.activeItems[0];
        if (!("key" in row)) {
            return;
        }
        const page = this.page;
        this.pending = this.pending.then(() => this.choose(row, page));
        if (row.closes) {
            quickPick.hide();
        }
    }

    /**
     * Does what the row says. The choice may have waited for an earlier one, so
     * its action always runs, but it changes the page only while the menu still
     * shows the page it was made on.
     */
    private async choose(row: MenuRow, page: MenuPage): Promise<void> {
        const isShown = () => this.quickPick !== null && this.page === page;

        if (row.opens) {
            if (isShown()) {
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

        if (isShown() && this.parent) {
            this.goBack();
        } else {
            this.refresh();
        }
    }
}

/**
 * `key`, or when no row has it any more, the key of the nearest row that was
 * above it. VS Code selects the first row without one, and the next Enter would
 * then run an action that the user did not go to.
 */
function nearestKey(rows: readonly Row[], shown: readonly Row[], key: string | undefined): string | undefined {
    const present = new Set(rows.map(keyOf));
    const above = shown.slice(0, shown.findIndex((row) => keyOf(row) === key) + 1).map(keyOf);
    return above.reverse().find((candidate) => candidate !== undefined && present.has(candidate));
}

function keyOf(row: Row | undefined): string | undefined {
    return row && "key" in row ? row.key : undefined;
}
