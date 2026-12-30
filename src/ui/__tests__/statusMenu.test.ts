import * as vscode from "vscode";
import { FakeQuickPick } from "../../__mocks__/vscode";
import { logger } from "../../utils";
import { ICONS } from "../autoImportState";
import { StatusBarHandler } from "../StatusBarHandler";

const TOGGLE_SETTINGS: Record<string, (current: unknown) => unknown> = {
    "general.autoImport": (current) => !(current ?? true),
    "behavior.preserveImportLocations": (current) => !(current ?? true),
};
const TOGGLE_COMMANDS: Record<string, string> = {
    "verseAutoImports.toggleAutoImport": "general.autoImport",
    "verseAutoImports.togglePreserveLocations": "behavior.preserveImportLocations",
};

describe("the status menu", () => {
    const getConfiguration = vscode.workspace.getConfiguration as jest.Mock;
    const executeCommand = vscode.commands.executeCommand as jest.Mock;
    const originalConfiguration = getConfiguration.getMockImplementation();
    let settings: Record<string, unknown>;
    let handler: StatusBarHandler;

    beforeEach(() => {
        jest.clearAllMocks();
        jest.useFakeTimers();
        settings = {};
        const write = async (key: string, value: unknown) => {
            settings[key] = value;
            const listeners = (vscode.workspace.onDidChangeConfiguration as jest.Mock).mock.calls;
            listeners.forEach(([listener]) => listener({ affectsConfiguration: (section: string) => `verseAutoImports.${key}`.startsWith(section) }));
        };
        getConfiguration.mockImplementation(() => ({
            get: (key: string, fallback: unknown) => settings[key] ?? fallback,
            inspect: () => undefined,
            update: jest.fn(write),
        }));
        executeCommand.mockImplementation(async (command: string) => {
            const key = TOGGLE_COMMANDS[command];
            if (key) {
                await write(key, TOGGLE_SETTINGS[key](settings[key]));
            }
        });
        handler = new StatusBarHandler();
    });

    afterEach(() => {
        handler.dispose();
        jest.useRealTimers();
        getConfiguration.mockImplementation(originalConfiguration);
        executeCommand.mockReset().mockResolvedValue(undefined);
        jest.clearAllMocks();
    });

    function openMenu(): FakeQuickPick {
        handler.showMenu();
        return shownPage();
    }

    /** The quick pick on the screen. Each page of the menu has its own. */
    function shownPage(): FakeQuickPick {
        const shown = (vscode.window.createQuickPick as jest.Mock).mock.results.map((result) => result.value as FakeQuickPick).filter((quickPick) => quickPick.visible);
        expect(shown).toHaveLength(1);
        return shown[0];
    }

    /** The rows as "label | description", without the separators. */
    function rows(menu: FakeQuickPick): string[] {
        return menu.items.filter((item) => item.kind === undefined).map((item) => [item.label, (item as vscode.QuickPickItem).description].filter(Boolean).join(" | "));
    }

    const SETTING_ROWS = [
        `${ICONS.on} Preserve Import Locations | On`,
        `${ICONS.on} Sort Imports Alphabetically | On`,
        `${ICONS.off} Dot Syntax | Off, using. /Path`,
        "$(list-unordered) Import Grouping | None $(chevron-right)",
        `${ICONS.on} Path Conversion Hints | On`,
        "$(eye) Hint Visibility | Current Line $(chevron-right)",
        "$(arrow-swap) Use Absolute Paths for All",
        "$(arrow-swap) Use Relative Paths for All",
        "$(output) View Output Logs",
        "$(export) Export Debug Logs",
        `${ICONS.settings} Open Settings`,
    ];

    it("lists its rows while auto import is on", () => {
        expect(rows(openMenu())).toEqual(["$(file-code) Optimize Imports", `${ICONS.on} Auto Import | On`, `${ICONS.snooze} Snooze | 5 minutes`, ...SETTING_ROWS]);
    });

    it("lists the snooze rows while snoozed", () => {
        handler.startSnooze(5);

        expect(rows(openMenu())).toEqual([
            "$(file-code) Optimize Imports",
            expect.stringMatching(/ Auto Import \| Snoozed until \d/),
            `${ICONS.cancelSnooze} Cancel Snooze`,
            "$(add) Add 5 Minutes",
            ...SETTING_ROWS,
        ]);
    });

    it("offers no snooze while auto import is off", () => {
        settings["general.autoImport"] = false;

        expect(rows(openMenu())).toEqual(["$(file-code) Optimize Imports", `${ICONS.off} Auto Import | Off`, ...SETTING_ROWS]);
    });

    it.each(["Auto Import", "Preserve Import Locations", "Sort Imports Alphabetically"])("stays open after %s, with the new state and the same row selected", async (label) => {
        await openMenu().accept(label);
        expect(shownPage().activeItems[0].label).toBe(`${ICONS.off} ${label}`);

        await shownPage().accept(label);
        expect(shownPage().activeItems[0].label).toBe(`${ICONS.on} ${label}`);
    });

    it("runs two quick choices of one toggle one after the other", async () => {
        const menu = openMenu();

        await Promise.all([menu.accept("Sort Imports"), menu.accept("Sort Imports")]);

        expect(settings["behavior.sortImportsAlphabetically"]).toBe(true);
    });

    it("runs a choice that waits for an earlier one, also when the menu closes first", async () => {
        const menu = openMenu();

        const choices = [menu.accept("Preserve Import Locations"), menu.accept("Sort Imports")];
        menu.hide();
        await Promise.all(choices);

        expect(settings).toEqual({ "behavior.preserveImportLocations": false, "behavior.sortImportsAlphabetically": false });
    });

    it("does nothing on Enter while the search finds no row, also when the rows change", async () => {
        const menu = openMenu();
        await menu.accept("Sort Imports");

        menu.value = "zzzz";
        await menu.pressEnter();
        handler.startSnooze(5);
        await shownPage().pressEnter();

        expect(settings).toEqual({ "behavior.sortImportsAlphabetically": false });
        expect(shownPage().found()).toEqual([]);
    });

    it("finds a row by its state and its value", () => {
        const menu = openMenu();

        menu.value = "off";
        expect(menu.found().map((row) => row.label)).toEqual([`${ICONS.off} Dot Syntax`]);

        menu.value = "current line";
        expect(menu.found().map((row) => row.label)).toEqual(["$(eye) Hint Visibility"]);
    });

    it.each([
        ["off", "Preserve Import Locations"],
        ["cancel", "Snooze"],
    ])("shows the changed row when a choice in a search for %s hides it", async (search, label) => {
        settings["behavior.preserveImportLocations"] = false;
        handler.startSnooze(5);
        openMenu().value = search;

        await shownPage().pressEnter();

        const menu = shownPage();
        expect(menu.activeItems[0].label).toContain(label);
        expect(menu.found()).toContain(menu.activeItems[0]);
        expect(menu.found().length).toBeGreaterThan(5);
        // The whole list is back, so the row can be out of view at the old position.
        expect(menu.keepScrollPosition).toBe(false);
    });

    it("keeps the search and its row when a snooze ends", () => {
        handler.startSnooze(5);
        const menu = openMenu();
        menu.value = "path";
        const { label } = menu.found()[1];
        menu.activeItems = [menu.found()[1]];

        jest.advanceTimersByTime(5 * 60 * 1000);

        expect(shownPage()).not.toBe(menu);
        expect(shownPage().value).toBe("path");
        expect(shownPage().activeItems[0].label).toBe(label);
    });

    it("keeps the search when a snooze ends and changes the selected row", () => {
        handler.startSnooze(5);
        openMenu().value = "auto";

        jest.advanceTimersByTime(5 * 60 * 1000);

        expect(shownPage().value).toBe("auto");
        expect(shownPage().activeItems[0].label).toBe(`${ICONS.on} Auto Import`);
    });

    it("selects no row that the search hides when a snooze ends", async () => {
        handler.startSnooze(5);
        openMenu().value = "add 5";

        jest.advanceTimersByTime(5 * 60 * 1000);
        await shownPage().pressEnter();

        expect(shownPage().value).toBe("add 5");
        expect(shownPage().activeItems).toEqual([]);
        expect(handler.isSnoozeActive()).toBe(false);
    });

    // VS Code sends the event for a hidden quick pick some time after the call.
    it("stays closed when the rows change before the event of the close arrives", async () => {
        handler.startSnooze(5);
        const menu = openMenu();
        jest.spyOn(menu, "hide").mockImplementation(() => {});

        await menu.accept("Open Settings");
        jest.advanceTimersByTime(5 * 60 * 1000);

        expect(vscode.window.createQuickPick).toHaveBeenCalledTimes(1);
    });

    it("keeps the search when another row changes", async () => {
        const menu = openMenu();
        menu.value = "path";

        await vscode.commands.executeCommand("verseAutoImports.togglePreserveLocations");

        expect(rows(menu)).toContain(`${ICONS.off} Preserve Import Locations | Off`);
        expect(menu.value).toBe("path");
    });

    it("shows the settings of the file that the user goes to", () => {
        const menu = openMenu();
        settings["behavior.sortImportsAlphabetically"] = false;

        (vscode.window.onDidChangeActiveTextEditor as jest.Mock).mock.calls.forEach(([listener]) => listener(undefined));

        expect(rows(menu)).toContain(`${ICONS.off} Sort Imports Alphabetically | Off`);
    });

    it("opens a submenu one time when its row is chosen two times", async () => {
        const menu = openMenu();
        await Promise.all([menu.accept("Import Grouping"), menu.accept("Import Grouping")]);

        await shownPage().accept("Digest First");

        expect(shownPage().title).toBe("Verse Auto Imports");
    });

    // VS Code reports a choice as a row number, which is another row when the rows moved.
    it("ignores a choice that arrives after its row moved", async () => {
        handler.startSnooze(5);
        const menu = openMenu();
        jest.advanceTimersByTime(5 * 60 * 1000);

        await menu.accept("Preserve Import Locations");

        expect(settings).toEqual({});
        expect(shownPage()).not.toBe(menu);
    });

    it("ignores a choice that arrives after its page is gone", async () => {
        const menu = openMenu();
        await menu.accept("Import Grouping");
        const submenu = shownPage();
        await submenu.accept("Digest First");

        await menu.accept("Optimize Imports");
        await submenu.accept("Local First");

        expect(executeCommand).not.toHaveBeenCalled();
        expect(settings).toEqual({ "behavior.importGrouping": "digestFirst" });
        expect(shownPage().title).toBe("Verse Auto Imports");
    });

    it("starts, extends and cancels a snooze without closing", async () => {
        await openMenu().accept("Snooze");
        expect(handler.isSnoozeActive()).toBe(true);
        expect(shownPage().activeItems[0].label).toContain("Cancel Snooze");

        await shownPage().accept("Add 5 Minutes");
        jest.advanceTimersByTime(9 * 60 * 1000);
        expect(handler.isSnoozeActive()).toBe(true);

        await shownPage().accept("Cancel Snooze");
        expect(handler.isSnoozeActive()).toBe(false);
        expect(shownPage().activeItems[0].label).toBe(`${ICONS.snooze} Snooze`);
    });

    it("shows the end of a snooze while it is open", () => {
        handler.startSnooze(5);
        openMenu();

        jest.advanceTimersByTime(5 * 60 * 1000);

        expect(rows(shownPage())).toContain(`${ICONS.on} Auto Import | On`);
    });

    it.each(["Cancel Snooze", "Add 5 Minutes"])("runs nothing on Enter when the end of a snooze takes the selected %s away", async (label) => {
        handler.startSnooze(5);
        const menu = openMenu();
        menu.activeItems = menu.items.filter((item) => item.label.includes(label));

        jest.advanceTimersByTime(5 * 60 * 1000);
        await shownPage().pressEnter();

        expect(shownPage().activeItems).toEqual([]);
        expect(handler.isSnoozeActive()).toBe(false);
        expect(settings).toEqual({});
    });

    it("runs nothing on Enter when a new state hides the selected row from the search", async () => {
        handler.startSnooze(5);
        openMenu().value = "snooz";
        expect(shownPage().activeItems[0].label).toContain("Auto Import");

        jest.advanceTimersByTime(5 * 60 * 1000);
        expect(shownPage().found()[0].label).toContain("Snooze");
        await shownPage().pressEnter();

        expect(shownPage().value).toBe("snooz");
        expect(handler.isSnoozeActive()).toBe(false);
        expect(settings).toEqual({});
    });

    it("keeps the scroll position for a new state, and not for another page", async () => {
        const menu = openMenu();
        expect(menu.keepScrollPosition).toBe(false);

        await menu.accept("Sort Imports");
        expect(menu.keepScrollPosition).toBe(true);

        await menu.accept("Hint Visibility");
        expect(shownPage().keepScrollPosition).toBe(false);

        await shownPage().accept("Always");
        expect(shownPage().keepScrollPosition).toBe(false);
    });

    it.each([
        ["Optimize Imports", ["verseAutoImports.optimizeImports"]],
        ["Export Debug Logs", ["verseAutoImports.exportDebugLogs"]],
        ["Open Settings", ["workbench.action.openSettings", "verseAutoImports"]],
    ])("closes before %s runs", async (label, command) => {
        const menu = openMenu();
        executeCommand.mockImplementation(async () => expect(menu.visible).toBe(false));

        await menu.accept(label);

        expect(executeCommand).toHaveBeenCalledWith(...command);
        expect(menu.dispose).toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
    });

    it("opens the user log channel and closes", async () => {
        const showUserChannel = jest.spyOn(logger, "showUserChannel").mockImplementation(() => {});
        const menu = openMenu();

        await menu.accept("View Output Logs");

        expect(showUserChannel).toHaveBeenCalledTimes(1);
        expect(menu.visible).toBe(false);
        showUserChannel.mockRestore();
    });

    it.each([
        ["Import Grouping", "Digest First", "behavior.importGrouping", "digestFirst"],
        ["Hint Visibility", "Always", "pathConversion.inlayHintVisibility", "always"],
    ])("writes a choice of %s and goes back to its row", async (submenu, option, setting, value) => {
        await openMenu().accept(submenu);
        const page = shownPage();
        expect(page.title).toBe(submenu);
        expect(page.buttons).toEqual([vscode.QuickInputButtons.Back]);
        expect(page.activeItems[0].label.startsWith(ICONS.on)).toBe(true);

        await page.accept(option);
        const menu = shownPage();
        expect(settings[setting]).toBe(value);
        expect(menu.title).toBe("Verse Auto Imports");
        expect(menu.buttons).toEqual([]);
        expect(menu.activeItems[0]).toMatchObject({ label: expect.stringContaining(submenu), description: `${option} $(chevron-right)` });
    });

    it("says in words which choice is selected", async () => {
        settings["behavior.importGrouping"] = "localFirst";
        await openMenu().accept("Import Grouping");

        expect(rows(shownPage())).toEqual([`${ICONS.off} None`, `${ICONS.off} Digest First | Verse.org, Fortnite.com, UnrealEngine.com`, `${ICONS.on} Local First | Selected, Your project`]);
    });

    it("goes back without a change on the back button", async () => {
        await openMenu().accept("Import Grouping");

        shownPage().back();

        const menu = shownPage();
        expect(menu.title).toBe("Verse Auto Imports");
        expect(menu.activeItems[0].label).toContain("Import Grouping");
        expect(settings).toEqual({});
    });

    it("shows the error of an action that fails and stays usable", async () => {
        const menu = openMenu();
        executeCommand.mockRejectedValueOnce(new Error("read-only settings"));

        await menu.click("Preserve Import Locations");
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("Action failed: read-only settings");

        await menu.click("Preserve Import Locations");
        expect(settings["behavior.preserveImportLocations"]).toBe(false);
    });
});
