import { StatusBarHandler } from "../StatusBarHandler";
import * as vscode from "vscode";

describe("StatusBarHandler snooze timer lifecycle", () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.clearAllTimers();
        jest.useRealTimers();
        jest.clearAllMocks();
    });

    function makeHandler(): StatusBarHandler {
        return new StatusBarHandler();
    }

    it("runs exactly one interval while snoozed", () => {
        const handler = makeHandler();
        expect(jest.getTimerCount()).toBe(0);

        handler.startSnooze(5);
        expect(jest.getTimerCount()).toBe(1);
    });

    it("does not leak an interval when snooze is started again while active", () => {
        const clearSpy = jest.spyOn(global, "clearInterval");
        const handler = makeHandler();

        handler.startSnooze(5);
        clearSpy.mockClear();

        // Re-invoke while already snoozed (reachable via the command palette).
        handler.startSnooze(5);

        // The prior interval must have been cleared, leaving exactly one.
        expect(clearSpy).toHaveBeenCalledTimes(1);
        expect(jest.getTimerCount()).toBe(1);
    });

    it("clears the interval on cancel", () => {
        const handler = makeHandler();
        handler.startSnooze(5);
        expect(jest.getTimerCount()).toBe(1);

        handler.cancelSnooze();
        expect(jest.getTimerCount()).toBe(0);
    });

    it("clears the interval on dispose", () => {
        const handler = makeHandler();
        handler.startSnooze(5);
        expect(jest.getTimerCount()).toBe(1);

        handler.dispose();
        expect(jest.getTimerCount()).toBe(0);
    });
});

describe("StatusBarHandler snooze state", () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.clearAllTimers();
        jest.useRealTimers();
        jest.clearAllMocks();
    });

    function makeHandler(): StatusBarHandler {
        return new StatusBarHandler();
    }

    function updateMock(): jest.Mock {
        return vscode.workspace.getConfiguration("verseAutoImports").update as jest.Mock;
    }

    it("suppresses auto imports while snoozed", () => {
        const handler = makeHandler();
        expect(handler.isSnoozeActive()).toBe(false);

        handler.startSnooze(5);
        expect(handler.isSnoozeActive()).toBe(true);
    });

    it("stops suppressing auto imports once the snooze expires", () => {
        const handler = makeHandler();
        handler.startSnooze(5);

        jest.advanceTimersByTime(5 * 60000);

        expect(handler.isSnoozeActive()).toBe(false);
    });

    it("stops suppressing auto imports when the snooze is cancelled", () => {
        const handler = makeHandler();
        handler.startSnooze(5);

        handler.cancelSnooze();

        expect(handler.isSnoozeActive()).toBe(false);
    });

    // Regression: a snooze used to write general.autoImport: false into global
    // user settings and only the in-memory interval ever restored it, so a
    // window reload during the snooze disabled auto imports permanently.
    it("does not touch user settings when a snooze starts, expires or is cancelled", () => {
        const update = updateMock();
        const handler = makeHandler();
        update.mockClear();

        handler.startSnooze(5);
        expect(update).not.toHaveBeenCalled();

        jest.advanceTimersByTime(5 * 60000);
        expect(update).not.toHaveBeenCalled();

        handler.startSnooze(5);
        handler.cancelSnooze();
        expect(update).not.toHaveBeenCalled();
    });

    it("leaves nothing disabled behind when disposed mid-snooze", () => {
        const update = updateMock();
        const handler = makeHandler();
        update.mockClear();

        handler.startSnooze(5);
        // Stands in for a window reload: dispose runs, the process goes away.
        handler.dispose();

        expect(update).not.toHaveBeenCalled();

        // A fresh handler, as created on the next activation, is not snoozed.
        expect(makeHandler().isSnoozeActive()).toBe(false);
    });
});

// Regression for #142: the constructor discarded the configuration listener's
// Disposable, so the listener outlived a handler that extension.ts does push
// onto context.subscriptions - full teardown was clearly the intent, and the
// one listener was the hole in it.
describe("StatusBarHandler teardown", () => {
    // Cleared before, not only after: the registration count below would
    // otherwise depend on every earlier block in the file clearing its own.
    beforeEach(() => {
        jest.clearAllMocks();
    });

    afterEach(() => {
        jest.clearAllMocks();
    });

    it("disposes the configuration listener", () => {
        const handler = new StatusBarHandler();

        const registrations = (vscode.workspace.onDidChangeConfiguration as jest.Mock).mock.results;
        expect(registrations).toHaveLength(1);
        const listener = registrations[0].value as { dispose: jest.Mock };

        handler.dispose();

        expect(listener.dispose).toHaveBeenCalledTimes(1);
    });
});

// The icon id below must stay in step with the contributes.icons entry in
// package.json; statusBarIcon.test.ts pins that entry against the font itself.
describe("StatusBarHandler display", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.clearAllTimers();
        jest.useRealTimers();
        jest.clearAllMocks();
    });

    interface ItemSurface {
        text: string;
        tooltip: { value: string };
        accessibilityInformation?: { label: string };
    }

    function makeItem(): { handler: StatusBarHandler; item: ItemSurface } {
        const handler = new StatusBarHandler();
        const item = (vscode.window.createStatusBarItem as jest.Mock).mock.results[0].value as ItemSurface;
        return { handler, item };
    }

    it("shows the icon glyph alone when idle", () => {
        expect(makeItem().item.text).toBe("$(verse-imports-icon)");
    });

    // While snoozed the countdown is the only visible sign that imports are
    // paused, so it must survive the move to an icon-only label.
    it("keeps the snooze countdown beside the icon", () => {
        const { handler, item } = makeItem();

        handler.startSnooze(5);
        expect(item.text).toBe("$(verse-imports-icon) 5 min");

        jest.advanceTimersByTime(90 * 1000);
        expect(item.text).toBe("$(verse-imports-icon) 4 min");
    });

    it("returns to the bare icon when the snooze is cancelled", () => {
        const { handler, item } = makeItem();
        handler.startSnooze(5);

        handler.cancelSnooze();

        expect(item.text).toBe("$(verse-imports-icon)");
    });

    // VS Code closes an open hover at each write to the item, so a write
    // without a change makes the links in the hover impossible to click.
    it("writes nothing to the item between two minutes of a snooze", () => {
        const { handler, item } = makeItem();
        handler.startSnooze(5);
        jest.advanceTimersByTime(1000);
        const write = jest.fn();
        for (const property of ["text", "tooltip", "accessibilityInformation"] as const) {
            const value = item[property];
            Object.defineProperty(item, property, { get: () => value, set: write });
        }

        jest.advanceTimersByTime(50 * 1000);

        expect(write).not.toHaveBeenCalled();
    });

    it("follows a snooze, its cancel and its end in the hover and for screen readers", () => {
        const { handler, item } = makeItem();
        const states = () => [item.tooltip.value, item.accessibilityInformation?.label];
        const on = [expect.stringContaining("Auto Import is on"), "Verse Auto Imports: on"];
        const snoozed = [expect.stringContaining("Auto Import is snoozed until"), expect.stringMatching(/^Verse Auto Imports: snoozed until \d/)];
        expect(states()).toEqual(on);

        handler.startSnooze(5);
        expect(states()).toEqual(snoozed);

        handler.cancelSnooze();
        expect(states()).toEqual(on);

        handler.startSnooze(5);
        jest.advanceTimersByTime(5 * 60 * 1000);
        expect(states()).toEqual(on);
    });

    describe("when the setting changes", () => {
        const getConfiguration = vscode.workspace.getConfiguration as jest.Mock;
        const original = getConfiguration.getMockImplementation();
        let autoImport: boolean;

        beforeEach(() => {
            autoImport = true;
            const config = { get: (key: string, fallback: unknown) => (key === "general.autoImport" ? autoImport : fallback) };
            getConfiguration.mockImplementation(() => config);
        });

        afterEach(() => {
            getConfiguration.mockImplementation(original);
        });

        function changeSetting(value: boolean): void {
            autoImport = value;
            const [listener] = (vscode.workspace.onDidChangeConfiguration as jest.Mock).mock.calls[0];
            listener({ affectsConfiguration: () => true });
        }

        it("shows off, and then on", () => {
            const { item } = makeItem();

            changeSetting(false);
            expect(item.tooltip.value).toContain("Auto Import is off");
            expect(item.accessibilityInformation).toEqual({ label: "Verse Auto Imports: off" });

            changeSetting(true);
            expect(item.tooltip.value).toContain("Auto Import is on");
        });

        it("ends a snooze without a message when it comes on", () => {
            const { handler, item } = makeItem();
            handler.startSnooze(5);
            (vscode.window.setStatusBarMessage as jest.Mock).mockClear();

            changeSetting(true);

            expect(handler.isSnoozeActive()).toBe(false);
            expect(item.text).toBe("$(verse-imports-icon)");
            expect(vscode.window.setStatusBarMessage).not.toHaveBeenCalled();
        });

        // The snooze holds for every folder, and the setting can go off for one.
        it("shows off but keeps the snooze when it goes off, and announces no resumed imports", () => {
            const { handler, item } = makeItem();
            handler.startSnooze(5);
            (vscode.window.setStatusBarMessage as jest.Mock).mockClear();

            changeSetting(false);
            expect(item.text).toBe("$(verse-imports-icon)");
            expect(item.tooltip.value).toContain("Auto Import is off");
            expect(handler.isSnoozeActive()).toBe(true);

            jest.advanceTimersByTime(5 * 60 * 1000);
            expect(vscode.window.setStatusBarMessage).not.toHaveBeenCalled();
        });

        it("shows the value for the file that the user goes to", () => {
            const { item } = makeItem();
            const [listener] = (vscode.window.onDidChangeActiveTextEditor as jest.Mock).mock.calls[0];

            autoImport = false;
            listener(undefined);

            expect(item.tooltip.value).toContain("Auto Import is off");
        });
    });
});

// Regression for the feedback-surface policy: routine acknowledgments are
// 3-second status bar messages, never notification toasts.
describe("StatusBarHandler acknowledgment surfaces", () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.clearAllTimers();
        jest.useRealTimers();
        jest.clearAllMocks();
    });

    function makeHandler(): StatusBarHandler {
        return new StatusBarHandler();
    }

    function statusBarTexts(): string[] {
        return (vscode.window.setStatusBarMessage as jest.Mock).mock.calls.map(([text]) => String(text));
    }

    it("acknowledges a snooze in the status bar, not a toast", () => {
        makeHandler().startSnooze(5);

        expect(statusBarTexts()).toContain("Auto imports snoozed for 5 minutes");
        expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
    });

    it("acknowledges a cancelled snooze in the status bar, not a toast", () => {
        const handler = makeHandler();
        handler.startSnooze(5);

        handler.cancelSnooze();

        expect(statusBarTexts()).toContain("Auto imports resumed");
        expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
    });

    it("announces an expired snooze in the status bar, not a toast", () => {
        makeHandler().startSnooze(5);

        jest.advanceTimersByTime(5 * 60 * 1000 + 1000);

        expect(statusBarTexts()).toContain("Auto imports resumed automatically");
        expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
    });
});
