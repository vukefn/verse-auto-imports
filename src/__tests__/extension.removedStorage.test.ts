import * as vscode from "vscode";
import { activate } from "../extension";

describe("the project cache that earlier versions stored", () => {
    const originalConfiguration = (vscode.workspace.getConfiguration as jest.Mock).getMockImplementation();

    beforeEach(() => {
        (vscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
            get: jest.fn().mockImplementation((_key: string, defaultValue?: unknown) => defaultValue),
            inspect: jest.fn().mockReturnValue(undefined),
            update: jest.fn().mockResolvedValue(undefined),
        });
    });

    afterEach(() => {
        (vscode.workspace.getConfiguration as jest.Mock).mockReset().mockImplementation(originalConfiguration);
    });

    /** Activates on a workspace that holds `stored`, and returns the storage writes. */
    function writesOnActivation(stored: Record<string, unknown>): unknown[][] {
        const workspaceState = { get: (key: string) => stored[key], update: jest.fn().mockResolvedValue(undefined), keys: () => Object.keys(stored) };
        activate({ subscriptions: [], workspaceState } as unknown as vscode.ExtensionContext);
        return workspaceState.update.mock.calls;
    }

    it("is removed at activation", () => {
        expect(writesOnActivation({ projectPathTree: {}, projectPathTreeMeta: {} })).toEqual([
            ["projectPathTree", undefined],
            ["projectPathTreeMeta", undefined],
        ]);
    });

    it("costs no write when there is none", () => {
        expect(writesOnActivation({})).toEqual([]);
    });
});
