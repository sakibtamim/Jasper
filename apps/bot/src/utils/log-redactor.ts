import type { FastifyServerOptions } from 'fastify';
import type { FastifyLoggerOptions, PinoLoggerOptions } from 'fastify/types/logger.js';

export const REDACTED = '[REDACTED]';

const SENSITIVE_KEY_EXACT = new Set([
    'authorization',
    'proxy-authorization',
    'cookie',
    'set-cookie',
    'cookies',
    'x-jasper-signature',
    'x-signature',
    'password',
    'passwd',
    'pwd',
    'token',
    'secret',
]);

const SENSITIVE_KEY_PATTERNS: readonly RegExp[] = [
    /(?:^|[_-])token$/i,
    /[a-z]Token$/,
    /(?:^|[_-])secret$/i,
    /[a-z]Secret$/,
    /(?:^|[_-])password$/i,
    /[a-z]Password$/,
    /(?:^|[_-])(?:api|private|encryption|signing|master)[_-]?key$/i,
    /(?:api|private|encryption|signing|master)Key$/i,
    /^cookie[_-]?secret$/i,
];

export function isSensitiveKey(key: string): boolean {
    const lower = key.toLowerCase();
    if (SENSITIVE_KEY_EXACT.has(lower)) {
        return true;
    }
    return SENSITIVE_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

// String redaction patterns ordered from most specific structured tokens to generic key/value pairs.
const POSTGRES_URL_PATTERN = /\b(postgres(?:ql)?:\/\/)([^:@\s/]+):([^@\s/]+)@/gi;
const DISCORD_BOT_TOKEN_PATTERN =
    /\b[MNO][A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,40}\b/g;
const DISCORD_MFA_TOKEN_PATTERN = /\bmfa\.[A-Za-z0-9_-]{80,}\b/g;

const QUOTED_AUTH_HEADER_PATTERN =
    /(["']?(?:proxy-)?authorization["']?\s*[:=]\s*)(["'])((?:\\.|(?!\2).)*)\2/gi;
const UNQUOTED_AUTH_HEADER_PATTERN =
    /(\b(?:proxy-)?authorization\s*[:=]\s*)(?:(?:Bearer|Bot|Basic|Token)\s+)?([^\s,;'"`}\]]+)/gi;
const BEARER_TOKEN_PATTERN = /(\bBearer\s+)([A-Za-z0-9._~+/=-]{8,})/gi;
const BOT_TOKEN_SCHEME_PATTERN =
    /(\bBot\s+)([A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]{10,})?)/g;

const QUOTED_COOKIE_PATTERN = /(["']?(?:set-)?cookie["']?\s*[:=]\s*)(["'])((?:\\.|(?!\2).)*)\2/gi;
const HEADER_COOKIE_PATTERN = /(\b(?:set-)?cookie\s*:\s*)([^\r\n}]+)/gi;
const EQUALS_COOKIE_PATTERN = /(\b(?:set-)?cookie\s*=\s*)([^\s,;'"`}\]]+)/gi;

const NAMED_SECRET_KEYS =
    '(?:(?:[a-z0-9_-]*[_-])?(?:token|secret|password)|(?:[a-z0-9_-]*)(?:access|refresh|bot|api|auth|session|csrf|bearer|discord|client|cookie|hmac|oauth|jwt|webhook|worker|master|db|user|raw)(?:token|secret|password)|(?:[a-z0-9_-]*[_-])?(?:api|private|encryption|signing|master)[_-]?key|x-(?:jasper-)?signature|passwd|pwd)';
const QUOTED_NAMED_SECRET_PATTERN = new RegExp(
    `(?<![a-zA-Z0-9_-])(["']?${NAMED_SECRET_KEYS}["']?\\s*[:=]\\s*)(["'])((?:\\\\.|(?!\\2).)*)\\2`,
    'gi',
);
const UNQUOTED_NAMED_SECRET_PATTERN = new RegExp(
    `(?<![a-zA-Z0-9_-])(${NAMED_SECRET_KEYS}\\s*[:=]\\s*)([^\\s&;,'"\`}\\]]+)`,
    'gi',
);

export function redactString(input: string): string {
    if (!input) return input;

    return input
        .replace(POSTGRES_URL_PATTERN, `$1${REDACTED}@`)
        .replace(DISCORD_BOT_TOKEN_PATTERN, REDACTED)
        .replace(DISCORD_MFA_TOKEN_PATTERN, REDACTED)
        .replace(QUOTED_AUTH_HEADER_PATTERN, `$1$2${REDACTED}$2`)
        .replace(UNQUOTED_AUTH_HEADER_PATTERN, `$1${REDACTED}`)
        .replace(BEARER_TOKEN_PATTERN, `$1${REDACTED}`)
        .replace(BOT_TOKEN_SCHEME_PATTERN, `$1${REDACTED}`)
        .replace(QUOTED_COOKIE_PATTERN, `$1$2${REDACTED}$2`)
        .replace(HEADER_COOKIE_PATTERN, `$1${REDACTED}`)
        .replace(EQUALS_COOKIE_PATTERN, `$1${REDACTED}`)
        .replace(QUOTED_NAMED_SECRET_PATTERN, `$1$2${REDACTED}$2`)
        .replace(UNQUOTED_NAMED_SECRET_PATTERN, `$1${REDACTED}`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null) return false;
    const proto = Object.getPrototypeOf(value) as unknown;
    return proto === Object.prototype || proto === null;
}

function redactInternal(value: unknown, seen: WeakSet<object>): unknown {
    if (typeof value === 'string') {
        return redactString(value);
    }

    if (value === null || typeof value !== 'object') {
        return value;
    }

    if (value instanceof Date) {
        return new Date(value.getTime());
    }

    if (value instanceof Error) {
        const cloned = new Error(redactString(value.message));
        cloned.name = value.name;
        if (value.stack) {
            cloned.stack = redactString(value.stack);
        }
        return cloned;
    }

    if (seen.has(value)) {
        return '[Circular]';
    }

    if (Array.isArray(value)) {
        seen.add(value);
        try {
            return value.map((item) => redactInternal(item, seen));
        } finally {
            seen.delete(value);
        }
    }

    if (!isPlainObject(value)) {
        // Leave non-plain runtime objects (e.g. Fastify req/res streams) intact for Pino serializers + redact paths.
        return value;
    }

    seen.add(value);
    try {
        const result: Record<string, unknown> = {};
        for (const [key, entryValue] of Object.entries(value)) {
            if (isSensitiveKey(key)) {
                result[key] = REDACTED;
            } else {
                result[key] = redactInternal(entryValue, seen);
            }
        }
        return result;
    } finally {
        seen.delete(value);
    }
}

export function redactValue<T>(value: T): T {
    return redactInternal(value, new WeakSet<object>()) as T;
}

export const FASTIFY_LOGGER_REDACT_PATHS: readonly string[] = [
    'req.headers.authorization',
    'req.headers["proxy-authorization"]',
    'req.headers.cookie',
    'req.headers["x-jasper-signature"]',
    'res.headers["set-cookie"]',
    'headers.authorization',
    'headers["proxy-authorization"]',
    'headers.cookie',
    'headers["set-cookie"]',
    'headers["x-jasper-signature"]',
    '*.authorization',
    '*.cookie',
    '*["set-cookie"]',
    '*.access_token',
    '*.accessToken',
    '*.refresh_token',
    '*.refreshToken',
    '*.client_secret',
    '*.clientSecret',
    '*.DISCORD_TOKEN',
    '*.ENCRYPTION_KEY',
    '*.RUNTIME_HMAC_SECRET',
    '*.COOKIE_SECRET',
    '*.password',
    '*.token',
    '*.secret',
    'authorization',
    'cookie',
    '["set-cookie"]',
    'access_token',
    'accessToken',
    'refresh_token',
    'refreshToken',
    'client_secret',
    'clientSecret',
    'DISCORD_TOKEN',
    'ENCRYPTION_KEY',
    'RUNTIME_HMAC_SECRET',
    'COOKIE_SECRET',
    'password',
    'token',
    'secret',
];

type CombinedFastifyLoggerOptions = FastifyLoggerOptions & PinoLoggerOptions;

function extractRedactPaths(existing: PinoLoggerOptions['redact']): string[] {
    if (!existing) return [];
    if (Array.isArray(existing)) return existing;
    return existing.paths;
}

export function buildRedactedFastifyLoggerOptions(
    existing?: CombinedFastifyLoggerOptions,
): CombinedFastifyLoggerOptions {
    const mergedPaths = Array.from(
        new Set([...FASTIFY_LOGGER_REDACT_PATHS, ...extractRedactPaths(existing?.redact)]),
    );

    const existingHook = existing?.hooks?.logMethod;

    return {
        ...existing,
        redact: {
            paths: mergedPaths,
            censor: REDACTED,
        },
        hooks: {
            ...existing?.hooks,
            logMethod(inputArgs, method, level) {
                const redactedArgs = inputArgs.map((arg) => redactValue(arg)) as typeof inputArgs;
                if (existingHook) {
                    existingHook.call(this, redactedArgs, method, level);
                    return;
                }
                method.apply(this, redactedArgs);
            },
        },
    };
}

export function withFastifyLoggerRedaction(
    fastifyOptions?: FastifyServerOptions,
): FastifyServerOptions {
    if (!fastifyOptions || fastifyOptions.logger === undefined || fastifyOptions.logger === false) {
        return {
            ...fastifyOptions,
            logger: false,
        };
    }

    if (fastifyOptions.logger === true) {
        return {
            ...fastifyOptions,
            logger: buildRedactedFastifyLoggerOptions(),
        };
    }

    return {
        ...fastifyOptions,
        logger: buildRedactedFastifyLoggerOptions(fastifyOptions.logger),
    };
}
