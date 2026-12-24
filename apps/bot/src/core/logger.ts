import {
    FASTIFY_LOGGER_REDACT_PATHS,
    REDACTED,
    redactString,
    redactValue,
    withFastifyLoggerRedaction,
} from '../utils/log-redactor.js';

export interface LogEntry {
    level: string;
    timestamp: string;
    module?: string;
    message: string;
    meta?: Record<string, unknown>;
}

export interface LogOptions {
    suppressOnWebUI?: boolean;
    meta?: Record<string, unknown>;
}

const logBuffer: LogEntry[] = [];
const MAX_LOGS = 50;

function safeStringifyMeta(meta: Record<string, unknown>): string {
    try {
        return redactString(
            JSON.stringify(meta, (_key, val: unknown) =>
                typeof val === 'bigint' ? val.toString() : val,
            ),
        );
    } catch {
        try {
            const seen = new WeakSet<object>();
            return redactString(
                JSON.stringify(meta, (_key, val: unknown) => {
                    if (typeof val === 'bigint') {
                        return val.toString();
                    }
                    if (typeof val === 'object' && val !== null) {
                        if (seen.has(val)) {
                            return '[Circular]';
                        }
                        seen.add(val);
                    }
                    return val;
                }),
            );
        } catch {
            return '"[Unserializable metadata]"';
        }
    }
}

function addLog(level: string, msg: string, options: LogOptions = {}) {
    const safeMsg = redactString(msg);
    const safeMeta = options.meta ? redactValue(options.meta) : undefined;

    // Parse module from message if present (e.g. "[workerpool] ...")
    const moduleMatch = safeMsg.match(/^\[([a-zA-Z0-9_-]+)\]\s*(.*)/);
    let module: string | undefined;
    let message = safeMsg;

    if (moduleMatch) {
        module = moduleMatch[1];
        message = moduleMatch[2];
    }

    const entry: LogEntry = {
        level,
        timestamp: new Date().toISOString(),
        module,
        message,
        ...(safeMeta ? { meta: safeMeta } : {}),
    };

    // Keep console output as string for terminal readability
    const metaSuffix = safeMeta ? ` ${safeStringifyMeta(safeMeta)}` : '';
    const consoleMsg = `[${level.toUpperCase()}] ${entry.timestamp} - ${safeMsg}${metaSuffix}`;

    console.log(consoleMsg);

    // Only add to buffer if not suppressed from WebUI
    if (!options.suppressOnWebUI) {
        logBuffer.unshift(entry);
        if (logBuffer.length > MAX_LOGS) {
            logBuffer.pop();
        }
    }
}

const chalkLike = {
    debug: (msg: string, options?: LogOptions): void => addLog('debug', msg, options),
    info: (msg: string, options?: LogOptions): void => addLog('info', msg, options),
    warn: (msg: string, options?: LogOptions): void => addLog('warn', msg, options),
    error: (msg: string, options?: LogOptions): void => addLog('error', msg, options),
};

export function getRecentLogs(): LogEntry[] {
    return logBuffer;
}

export function clearRecentLogs(): void {
    logBuffer.length = 0;
}

export {
    FASTIFY_LOGGER_REDACT_PATHS,
    REDACTED,
    redactString,
    redactValue,
    withFastifyLoggerRedaction,
};

export default chalkLike;
