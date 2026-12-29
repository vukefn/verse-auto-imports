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
    /** Whether a choice is being carried out, so that a change of the rows comes from it. */
    private choosing = false;

    constructor(private page: MenuPage) {}

    show(): void {
        this.openPage(this.page, this.page.initialKey?.());
    }

    /** Shows the current state, with the same row still selected. Does nothing when no row changed. */
    refresh(): void {
        this.update(false);
    }

    /** Does the refresh, with `force` also when no row changed. */
    private update(force: boolean): void {
        const quickPick = this.quickPick;
        if (!quickPick) {
            return;
        }
        const rows = this.page.rows();
        const shown = quickPick.items;
        if (!force && JSON.stringify(rows) === JSON.stringify(shown)) {
            return;
        }

        const active = quickPick.activeItems[0] as Row | undefined;
        const row = active && nearestRow(rows, shown, active);
        // A choice can change its row so that the search hides it, such as "off"
        // for a row that is now on. The search ends then, so the user sees what
        // they changed. No other change ends it, because the user can be typing.
        const endsSearch = this.choosing && quickPick.value !== "" && JSON.stringify(row) !== JSON.stringify(active);
        const search = endsSearch ? "" : quickPick.value;
        // A row that the search hides must not be selected: Enter would run it.
        const selected = row && (JSON.stringify(row) === JSON.stringify(active) || isFoundBy(row, search)) ? row : undefined;

        if (JSON.stringify(rows.map(keyOf)) !== JSON.stringify(shown.map(keyOf))) {
            this.openPage(this.page, keyOf(selected), search);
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
        this.close();
    }

    /** Hides the menu. The event for it comes later, and a refresh before that must not open the menu again. */
    private close(): void {
        const quickPick = this.quickPick;
        this.quickPick = null;
        quickPick?.hide();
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
            this.close();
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

        const shown = this.quickPick?.items;
        this.choosing = true;
        let failed = false;
        try {
            await row.run?.();
        } catch (error) {
            failed = true;
            logger.error("QuickMenu", `Menu action failed: ${error}`);
            vscode.window.showErrorMessage(`Action failed: ${error instanceof Error ? error.message : String(error)}`);
        }

        if (!failed && isShown() && this.parent) {
            this.goBack();
        } else {
            // VS Code ignores a second click on a row that it still has as the
            // chosen one, so a choice that changed no row sets the rows again.
            this.update(this.quickPick?.items === shown);
        }
        this.choosing = false;
    }
}

/**
 * The row of `rows` with the key of `active`, or when it is gone, the nearest
 * row that was above it. VS Code selects the first row without one, and the next
 * Enter would then run an action that the user did not go to.
 */
function nearestRow(rows: readonly Row[], shown: readonly Row[], active: Row): Row | undefined {
    const above = shown.slice(0, shown.findIndex((row) => keyOf(row) === keyOf(active)) + 1).reverse();
    for (const candidate of above) {
        const row = rows.find((other) => keyOf(other) !== undefined && keyOf(other) === keyOf(candidate));
        if (row) {
            return row;
        }
    }
    return undefined;
}

/** Whether the search surely leaves the row in the list. VS Code also finds letters that are not together. */
function isFoundBy(row: Row, search: string): boolean {
    const label = row.label.replace(/\$\([^)]*\)/g, "");
    return [label, row.description ?? ""].some((text) => text.toLowerCase().includes(search.toLowerCase()));
}

function keyOf(row: Row | undefined): string | undefined {
    return row && "key" in row ? row.key : undefined;
}
