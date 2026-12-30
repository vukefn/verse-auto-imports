import * as vscode from "vscode";
import { EnvironmentSnapshot, formatEnvironmentLines, readSessionState } from "./environment";

/** Severity in ascending order, because the values are compared. */
export enum LogLevel {
    TRACE = 0,
    DEBUG = 1,
    INFO = 2,
    WARN = 3,
    ERROR = 4,
    FATAL = 5,
}

interface LogData {
    [key: string]: unknown;
}

/**
 * Writes to two output channels: INFO and above reach the channel the user sees,
 * and every level reaches the debug channel and the export buffer.
 */
export class Logger {
    private static instance: Logger;
    private userChannel: vscode.OutputChannel;
    private debugChannel: vscode.OutputChannel;
    private performanceTimers: Map<string, number> = new Map();
    private logBuffer: string[] = [];
    private environment?: EnvironmentSnapshot;
    private readonly MAX_LOG_ENTRIES = 10000;

    private constructor() {
        this.userChannel = vscode.window.createOutputChannel("Verse Auto Imports");
        this.debugChannel = vscode.window.createOutputChannel("Verse Auto Imports - Debug");
    }

    /**
     * The one Logger, created on first call with both output channels, so the
     * extension host must be up.
     */
    public static getInstance(): Logger {
        if (!Logger.instance) {
            Logger.instance = new Logger();
        }
        return Logger.instance;
    }

    /** Hands both channels to the extension context, which disposes them on deactivation. */
    public initialize(context: vscode.ExtensionContext): void {
        context.subscriptions.push(this.userChannel);
        context.subscriptions.push(this.debugChannel);
    }

    /** Records the build and the host for the header of an exported log. */
    public setEnvironment(snapshot: EnvironmentSnapshot): void {
        this.environment = snapshot;
    }

    public trace(module: string, message: string, data?: LogData): void {
        this.log(LogLevel.TRACE, module, message, data);
    }

    public debug(module: string, message: string, data?: LogData): void {
        this.log(LogLevel.DEBUG, module, message, data);
    }

    public info(module: string, message: string, data?: LogData): void {
        this.log(LogLevel.INFO, module, message, data);
    }

    public warn(module: string, message: string, data?: LogData): void {
        this.log(LogLevel.WARN, module, message, data);
    }

    private extractErrorData(error: Error | unknown): LogData {
        if (error instanceof Error) {
            return {
                errorMessage: error.message,
                errorStack: error.stack,
            };
        }
        return { error: String(error) };
    }

    /**
     * @param error unwrapped into errorMessage and errorStack, which override
     * keys of the same name in `data`
     */
    public error(module: string, message: string, error?: Error | unknown, data?: LogData): void {
        const logData = error ? { ...data, ...this.extractErrorData(error) } : { ...data };
        this.log(LogLevel.ERROR, module, message, logData);
    }

    /**
     * @param error unwrapped as in `error()`
     */
    public fatal(module: string, message: string, error?: Error | unknown, data?: LogData): void {
        const logData = error ? { ...data, ...this.extractErrorData(error) } : { ...data };
        this.log(LogLevel.FATAL, module, message, logData);
    }

    public startTimer(operationId: string): void {
        this.performanceTimers.set(operationId, Date.now());
    }

    /**
     * Stops the timer, logs the elapsed time and returns it in milliseconds. Over a
     * second it logs at WARN, which the user sees. Returns 0 for an operation that
     * was never started.
     */
    public endTimer(operationId: string, module: string, message: string): number {
        const startTime = this.performanceTimers.get(operationId);
        if (!startTime) {
            this.warn(module, `Timer '${operationId}' was not started`);
            return 0;
        }

        const duration = Date.now() - startTime;
        this.performanceTimers.delete(operationId);

        const logLevel = duration > 1000 ? LogLevel.WARN : LogLevel.DEBUG;
        this.log(logLevel, module, `${message} (${duration}ms)`, { duration, operationId });

        return duration;
    }

    public showUserChannel(): void {
        this.userChannel.show();
    }

    public showDebugChannel(): void {
        this.debugChannel.show();
    }

    /** Clears what both channels display. The export buffer stays. */
    public clearChannels(): void {
        this.userChannel.clear();
        this.debugChannel.clear();
    }

    /** The whole export: a header identifying the build, then every buffered entry. */
    public getDebugLogsAsString(): string {
        const header = [
            "Verse Auto Imports - Debug Log Export",
            `Exported: ${new Date().toISOString()}`,
            `Entries: ${this.logBuffer.length}`,
            // The activation entries can be gone from the buffer.
            ...(this.environment ? formatEnvironmentLines(this.environment, readSessionState()) : []),
            "-------------------------------------------",
            "",
        ].join("\n");

        return header + this.logBuffer.join("\n");
    }

    /**
     * Prompts for a location and writes the export there. Undefined when the user
     * cancels; a failed write throws.
     */
    public async exportDebugLogs(): Promise<vscode.Uri | undefined> {
        const timestamp = this.formatTimestampForFilename(new Date());
        const defaultFileName = `verseAutoImports_debugLogs_${timestamp}.log`;

        const uri = await vscode.window.showSaveDialog({
            defaultUri: vscode.Uri.file(defaultFileName),
            filters: {
                "Log Files": ["log"],
                "Text Files": ["txt"],
                "All Files": ["*"],
            },
            saveLabel: "Export Debug Logs",
            title: "Export Verse Auto Imports Debug Logs",
        });

        if (!uri) {
            return undefined;
        }

        try {
            const content = this.getDebugLogsAsString();
            const encoder = new TextEncoder();
            await vscode.workspace.fs.writeFile(uri, encoder.encode(content));

            this.info("Logger", `Debug logs exported to ${uri.fsPath}`);
            return uri;
        } catch (error) {
            this.error("Logger", "Failed to export debug logs", error);
            throw error;
        }
    }

    /** Local time as `YYYYMMDD_HHMMSS`, safe for a filename on any platform. */
    private formatTimestampForFilename(date: Date): string {
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, "0");
        const day = String(date.getDate()).padStart(2, "0");
        const hours = String(date.getHours()).padStart(2, "0");
        const minutes = String(date.getMinutes()).padStart(2, "0");
        const seconds = String(date.getSeconds()).padStart(2, "0");

        return `${year}${month}${day}_${hours}${minutes}${seconds}`;
    }

    private log(level: LogLevel, module: string, message: string, data?: LogData): void {
        const timestamp = new Date();
        const levelName = LogLevel[level];

        if (level >= LogLevel.INFO) {
            const userFormat = this.formatUserMessage(timestamp, levelName, message);
            this.userChannel.appendLine(userFormat);
        }

        // The debug format also has the module name and the data.
        const debugFormat = this.formatDebugMessage(timestamp, levelName, module, message, data);
        this.debugChannel.appendLine(debugFormat);

        this.addToBuffer(debugFormat);
    }

    /** Appends to the export buffer, dropping the oldest entry once it holds MAX_LOG_ENTRIES. */
    private addToBuffer(logEntry: string): void {
        if (this.logBuffer.length >= this.MAX_LOG_ENTRIES) {
            this.logBuffer.shift();
        }
        this.logBuffer.push(logEntry);
    }

    private formatUserMessage(timestamp: Date, level: string, message: string): string {
        const time = timestamp.toTimeString().substring(0, 8);
        return `[${time}] [${level}] ${message}`;
    }

    private formatDebugMessage(timestamp: Date, level: string, module: string, message: string, data?: LogData): string {
        const time = timestamp.toISOString().substring(11, 23);
        let formatted = `[${time}] [${level}] [${module}] ${message}`;

        if (data && Object.keys(data).length > 0) {
            const dataStr = this.formatLogData(data);
            if (dataStr) {
                formatted += ` ${dataStr}`;
            }
        }

        return formatted;
    }

    /**
     * Renders the data object into one line, dropping undefined and null entries. A
     * stack trace goes on lines of its own.
     */
    private formatLogData(data: LogData): string {
        const parts: string[] = [];

        for (const [key, value] of Object.entries(data)) {
            if (key === "errorStack" && typeof value === "string") {
                parts.push(`\n  Stack trace:\n    ${value.replace(/\n/g, "\n    ")}`);
            } else if (value !== undefined && value !== null) {
                let valueStr: string;
                if (typeof value === "string") {
                    valueStr = value;
                } else if (typeof value === "object") {
                    try {
                        valueStr = JSON.stringify(value, null, 2);
                    } catch {
                        valueStr = String(value);
                    }
                } else {
                    valueStr = String(value);
                }
                parts.push(`${key}=${valueStr}`);
            }
        }

        return parts.length > 0 ? `{ ${parts.join(", ")} }` : "";
    }
}

/** The shared logger. Take this rather than calling `getInstance` again. */
export const logger = Logger.getInstance();
