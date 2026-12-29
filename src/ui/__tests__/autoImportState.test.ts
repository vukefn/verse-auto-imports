import { ICONS, stateHover } from "../autoImportState";

const SETTINGS_LINK = `[${ICONS.settings} Open Settings](command:workbench.action.openSettings?%5B%22verseAutoImports%22%5D)`;
const GAP = "&nbsp;&nbsp;&nbsp;";

describe("stateHover", () => {
    it("offers a snooze while auto import is on", () => {
        const hover = stateHover({ kind: "on" });

        expect(hover.value).toBe(`${ICONS.on} Auto Import is on\n\n[${ICONS.snooze} Snooze](command:verseAutoImports.snoozeAutoImport)${GAP}${SETTINGS_LINK}`);
        expect(hover.supportThemeIcons).toBe(true);
    });

    it("gives the end of a snooze as a clock time and offers to cancel it", () => {
        const until = new Date(2026, 0, 1, 14, 35).getTime();

        const [state, links] = stateHover({ kind: "snoozed", until }).value.split("\n\n");

        // The hour depends on the locale of the machine.
        expect(state.startsWith(`${ICONS.snooze} Auto Import is snoozed until `)).toBe(true);
        expect(state).toMatch(/\d{1,2}\D35/);
        expect(links).toBe(`[${ICONS.cancelSnooze} Cancel Snooze](command:verseAutoImports.cancelSnooze)${GAP}${SETTINGS_LINK}`);
    });

    it("offers to turn auto import on while it is off", () => {
        const [state, links] = stateHover({ kind: "off" }).value.split("\n\n");

        expect(state).toBe(`${ICONS.off} Auto Import is off`);
        expect(links).toBe(`[${ICONS.on} Turn On](command:verseAutoImports.toggleAutoImport)${GAP}${SETTINGS_LINK}`);
    });

    it.each([
        [{ kind: "on" } as const, "verseAutoImports.snoozeAutoImport"],
        [{ kind: "snoozed", until: 0 } as const, "verseAutoImports.cancelSnooze"],
        [{ kind: "off" } as const, "verseAutoImports.toggleAutoImport"],
    ])("trusts only the commands of its own links for %j", (state, command) => {
        expect(stateHover(state).isTrusted).toEqual({ enabledCommands: [command, "workbench.action.openSettings"] });
    });
});
