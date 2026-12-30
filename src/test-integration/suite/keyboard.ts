/** The port that runTests.ts opens for the DevTools protocol of the VS Code window. */
const DEVTOOLS_PORT = process.env.VAI_DEVTOOLS_PORT;

interface DevToolsSocket {
    onopen: (() => void) | null;
    onerror: (() => void) | null;
    onmessage: ((event: { data: string }) => void) | null;
    send(data: string): void;
    close(): void;
}

/**
 * Presses Ctrl and a letter in the VS Code window. A copy that a command starts
 * has no user gesture, and then Chromium sends no copy event, so VS Code writes
 * the text without the data of the paste providers.
 */
export async function pressCtrl(letter: string): Promise<void> {
    const targets = (await (await fetch(`http://127.0.0.1:${DEVTOOLS_PORT}/json`)).json()) as { type: string; url: string; webSocketDebuggerUrl: string }[];
    const page = targets.find(({ type, url }) => type === "page" && url.includes("workbench"));
    if (!page) {
        throw new Error(`No workbench page in: ${targets.map(({ url }) => url).join(", ")}`);
    }
    const WebSocketClass = (globalThis as unknown as { WebSocket: new (url: string) => DevToolsSocket }).WebSocket;
    const socket = new WebSocketClass(page.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        socket.onerror = () => reject(new Error("No connection to the DevTools of the VS Code window"));
    });

    const send = (id: number, type: "rawKeyDown" | "keyUp"): Promise<void> =>
        new Promise((resolve, reject) => {
            socket.onmessage = ({ data }) => {
                const answer = JSON.parse(data) as { id?: number; error?: { message: string } };
                if (answer.id === id) {
                    answer.error ? reject(new Error(answer.error.message)) : resolve();
                }
            };
            const params = { type, modifiers: 2, key: letter, code: `Key${letter.toUpperCase()}`, windowsVirtualKeyCode: letter.toUpperCase().charCodeAt(0) };
            socket.send(JSON.stringify({ id, method: "Input.dispatchKeyEvent", params }));
        });
    try {
        await send(1, "rawKeyDown");
        await send(2, "keyUp");
    } finally {
        socket.close();
    }
}
