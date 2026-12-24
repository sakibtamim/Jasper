import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildServer } from '../../api/server.js';
import logger, { clearRecentLogs, getRecentLogs } from '../../core/logger.js';
import { REDACTED, redactString, redactValue } from '../log-redactor.js';

describe('Logger Secret Redaction', () => {
    const FAKE_DISCORD_TOKEN = [
        'MTIzNDU2Nzg5MDEyMzQ1Njc4OTAx',
        'GhIjKl',
        'abcdefghijklmnopqrstuvwxyz0123456',
    ].join('.');
    const FAKE_O_PREFIX_DISCORD_TOKEN = [
        'OTk4ODc3NjY1NTQ0MzMyMjEx',
        'XyZaBc',
        '0123456789abcdefghijklmnopqrs',
    ].join('.');
    const FAKE_WORKER_TOKEN = 'worker-secret-token-value-998877';
    const FAKE_ENCRYPTION_KEY = 'enc-key-0123456789abcdef0123456789abcdef';
    const FAKE_HMAC_SECRET = 'hmac-super-secret-value-445566';
    const FAKE_ACCESS_TOKEN = ['ya29', 'access-secret-token-value'].join('.');
    const FAKE_REFRESH_TOKEN = ['1//', 'refresh-secret-token-value'].join('');
    const FAKE_CLIENT_SECRET = 'discord-client-secret-778899';
    const FAKE_COOKIE = 'session_id=s%3Atop-secret-session-cookie.sig123; HttpOnly; Path=/';
    const FAKE_PG_PASS = 'Sup3rS3cr3tPgPass!';
    const FAKE_PG_URL = `postgres://jasper_admin:${FAKE_PG_PASS}@db.internal:5432/jasper_prod?sslmode=require`;
    const FAKE_PGSQL_URL = `postgresql://hosted_user:${FAKE_PG_PASS}@10.0.0.5:5440/hosted`;

    let consoleSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        clearRecentLogs();
        consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
        consoleSpy.mockRestore();
        clearRecentLogs();
    });

    describe('redactString', () => {
        it('redacts Discord tokens, env secrets, auth headers, cookies, OAuth tokens, and Postgres URLs', () => {
            const raw = [
                `DISCORD_TOKEN=${FAKE_DISCORD_TOKEN}`,
                `MISTY_TOKEN=${FAKE_WORKER_TOKEN}`,
                `rawToken=${FAKE_DISCORD_TOKEN}`,
                `ENCRYPTION_KEY=${FAKE_ENCRYPTION_KEY}`,
                `RUNTIME_HMAC_SECRET=${FAKE_HMAC_SECRET}`,
                `Authorization: Bearer ${FAKE_ACCESS_TOKEN}`,
                `Authorization: Bot ${FAKE_DISCORD_TOKEN}`,
                `Cookie: ${FAKE_COOKIE}`,
                `Set-Cookie: ${FAKE_COOKIE}`,
                `access_token=${FAKE_ACCESS_TOKEN}&refresh_token=${FAKE_REFRESH_TOKEN}&client_secret=${FAKE_CLIENT_SECRET}`,
                `db=${FAKE_PG_URL}`,
                `replica=${FAKE_PGSQL_URL}`,
            ].join('\n');

            const redacted = redactString(raw);

            expect(redacted).not.toContain(FAKE_DISCORD_TOKEN);
            expect(redacted).not.toContain(FAKE_WORKER_TOKEN);
            expect(redacted).not.toContain(FAKE_ENCRYPTION_KEY);
            expect(redacted).not.toContain(FAKE_HMAC_SECRET);
            expect(redacted).not.toContain(FAKE_ACCESS_TOKEN);
            expect(redacted).not.toContain(FAKE_REFRESH_TOKEN);
            expect(redacted).not.toContain(FAKE_CLIENT_SECRET);
            expect(redacted).not.toContain('top-secret-session-cookie');
            expect(redacted).not.toContain(FAKE_PG_PASS);
            expect(redacted).not.toContain('jasper_admin:');
            expect(redacted).not.toContain('hosted_user:');

            // Host and database name stay intact for diagnostics
            expect(redacted).toContain(`postgres://${REDACTED}@db.internal:5432/jasper_prod`);
            expect(redacted).toContain(`postgresql://${REDACTED}@10.0.0.5:5440/hosted`);
        });

        it('preserves benign operational log lines without false positives', () => {
            const benign =
                '[playback] Now playing in 123456789012345678: Never Gonna Give You Up (https://youtube.com/watch?v=dQw4w9WgXcQ) via Bot Jasper';
            expect(redactString(benign)).toBe(benign);
        });

        it('redacts O-prefix Discord bot tokens and standalone, hyphenated, and key-variant secret names', () => {
            const raw = [
                `bot=${FAKE_O_PREFIX_DISCORD_TOKEN}`,
                'token=standalone-token-val',
                'secret=standalone-secret-val',
                'api-token=hyphenated-api-token',
                'client-secret="quoted-client-secret"',
                'api_key=snake-api-key',
                'apiKey=camel-api-key',
                'private_key=snake-private-key',
                'privateKey="quoted-private-key"',
                'signing_key=snake-signing-key',
                'signingKey=camel-signing-key',
            ].join('\n');

            const redacted = redactString(raw);

            expect(redacted).not.toContain(FAKE_O_PREFIX_DISCORD_TOKEN);
            expect(redacted).not.toContain('standalone-token-val');
            expect(redacted).not.toContain('standalone-secret-val');
            expect(redacted).not.toContain('hyphenated-api-token');
            expect(redacted).not.toContain('quoted-client-secret');
            expect(redacted).not.toContain('snake-api-key');
            expect(redacted).not.toContain('camel-api-key');
            expect(redacted).not.toContain('snake-private-key');
            expect(redacted).not.toContain('quoted-private-key');
            expect(redacted).not.toContain('snake-signing-key');
            expect(redacted).not.toContain('camel-signing-key');

            expect(redacted).toContain(`token=${REDACTED}`);
            expect(redacted).toContain(`secret=${REDACTED}`);
            expect(redacted).toContain(`api-token=${REDACTED}`);
            expect(redacted).toContain(`client-secret="${REDACTED}"`);
            expect(redacted).toContain(`api_key=${REDACTED}`);
            expect(redacted).toContain(`apiKey=${REDACTED}`);
            expect(redacted).toContain(`private_key=${REDACTED}`);
            expect(redacted).toContain(`privateKey="${REDACTED}"`);
            expect(redacted).toContain(`signing_key=${REDACTED}`);
            expect(redacted).toContain(`signingKey=${REDACTED}`);
        });
    });

    describe('redactValue', () => {
        it('recursively redacts sensitive keys, nested arrays, strings, errors, and circular references', () => {
            const circular: Record<string, unknown> = {
                guildId: 'guild-123',
                DISCORD_TOKEN: FAKE_DISCORD_TOKEN,
                JASPER_WORKER_MISTY_TOKEN: FAKE_WORKER_TOKEN,
                ENCRYPTION_KEY: FAKE_ENCRYPTION_KEY,
                RUNTIME_HMAC_SECRET: FAKE_HMAC_SECRET,
                headers: {
                    authorization: `Bearer ${FAKE_ACCESS_TOKEN}`,
                    cookie: FAKE_COOKIE,
                    'set-cookie': [FAKE_COOKIE],
                    'x-request-id': 'req-42',
                },
                oauth: {
                    access_token: FAKE_ACCESS_TOKEN,
                    refresh_token: FAKE_REFRESH_TOKEN,
                    client_secret: FAKE_CLIENT_SECRET,
                },
                databaseUrl: FAKE_PG_URL,
                error: new Error(`Connection failed for ${FAKE_PG_URL}`),
            };
            circular.self = circular;

            const redacted = redactValue(circular);

            expect(redacted.guildId).toBe('guild-123');
            expect(redacted.DISCORD_TOKEN).toBe(REDACTED);
            expect(redacted.JASPER_WORKER_MISTY_TOKEN).toBe(REDACTED);
            expect(redacted.ENCRYPTION_KEY).toBe(REDACTED);
            expect(redacted.RUNTIME_HMAC_SECRET).toBe(REDACTED);
            expect(redacted.headers).toEqual({
                authorization: REDACTED,
                cookie: REDACTED,
                'set-cookie': REDACTED,
                'x-request-id': 'req-42',
            });
            expect(redacted.oauth).toEqual({
                access_token: REDACTED,
                refresh_token: REDACTED,
                client_secret: REDACTED,
            });
            expect(redacted.databaseUrl).toBe(
                `postgres://${REDACTED}@db.internal:5432/jasper_prod?sslmode=require`,
            );
            expect(redacted.error).toBeInstanceOf(Error);
            expect((redacted.error as Error).message).not.toContain(FAKE_PG_PASS);
            expect((redacted.error as Error).message).toContain(
                `postgres://${REDACTED}@db.internal:5432/jasper_prod`,
            );
            expect(redacted.self).toBe('[Circular]');
        });

        it('preserves shared non-circular DAG object and array references without false [Circular] markers', () => {
            const sharedObj = { guildId: 'guild-dag', token: FAKE_WORKER_TOKEN };
            const sharedArr = [`api_key=secret-in-array`, 'visible-item'];
            const payload = {
                first: sharedObj,
                second: sharedObj,
                arrOne: sharedArr,
                arrTwo: sharedArr,
            };

            const redacted = redactValue(payload);

            expect(redacted.first).toEqual({ guildId: 'guild-dag', token: REDACTED });
            expect(redacted.second).toEqual({ guildId: 'guild-dag', token: REDACTED });
            expect(redacted.arrOne).toEqual([`api_key=${REDACTED}`, 'visible-item']);
            expect(redacted.arrTwo).toEqual([`api_key=${REDACTED}`, 'visible-item']);
        });
    });

    describe('core logger integration', () => {
        it('redacts secrets from both console output and in-memory WebUI log buffer', () => {
            logger.error(
                `[auth] Failed with DISCORD_TOKEN=${FAKE_DISCORD_TOKEN} and db ${FAKE_PG_URL}`,
                {
                    meta: {
                        authorization: `Bearer ${FAKE_ACCESS_TOKEN}`,
                        cookie: FAKE_COOKIE,
                        RUNTIME_HMAC_SECRET: FAKE_HMAC_SECRET,
                        guildId: 'guild-safe-1',
                    },
                },
            );

            expect(consoleSpy).toHaveBeenCalledTimes(1);
            const emittedConsole = String(consoleSpy.mock.calls[0][0]);
            expect(emittedConsole).not.toContain(FAKE_DISCORD_TOKEN);
            expect(emittedConsole).not.toContain(FAKE_PG_PASS);
            expect(emittedConsole).not.toContain(FAKE_ACCESS_TOKEN);
            expect(emittedConsole).not.toContain('top-secret-session-cookie');
            expect(emittedConsole).not.toContain(FAKE_HMAC_SECRET);
            expect(emittedConsole).toContain('guild-safe-1');
            expect(emittedConsole).toContain(REDACTED);

            const recent = getRecentLogs();
            expect(recent).toHaveLength(1);
            expect(recent[0].module).toBe('auth');
            expect(recent[0].message).not.toContain(FAKE_DISCORD_TOKEN);
            expect(recent[0].message).not.toContain(FAKE_PG_PASS);
            expect(recent[0].meta).toEqual({
                authorization: REDACTED,
                cookie: REDACTED,
                RUNTIME_HMAC_SECRET: REDACTED,
                guildId: 'guild-safe-1',
            });
        });

        it('does not crash when logging BigInt, circular non-plain objects, or throwing toJSON metadata', () => {
            class CircularNonPlain {
                public label = 'custom-node';
                public self?: CircularNonPlain;
            }
            const circularInstance = new CircularNonPlain();
            circularInstance.self = circularInstance;

            const throwingToJson = {
                toJSON() {
                    throw new Error('toJSON boom');
                },
            };

            expect(() => {
                logger.info('[diag] BigInt metadata', {
                    meta: {
                        guildId: 'guild-bigint',
                        snowflake: 12345678901234567890n,
                    },
                });
            }).not.toThrow();

            expect(() => {
                logger.info('[diag] Circular non-plain metadata', {
                    meta: {
                        node: circularInstance,
                    },
                });
            }).not.toThrow();

            expect(() => {
                logger.info('[diag] Throwing toJSON metadata', {
                    meta: {
                        broken: throwingToJson,
                    },
                });
            }).not.toThrow();

            expect(consoleSpy).toHaveBeenCalledTimes(3);
            expect(String(consoleSpy.mock.calls[0][0])).toContain('12345678901234567890');
            expect(String(consoleSpy.mock.calls[1][0])).toContain('[Circular]');
            expect(String(consoleSpy.mock.calls[2][0])).toContain('[Unserializable metadata]');
        });
    });

    describe('Fastify Pino logger redaction', () => {
        it('redacts request headers, cookies, structured secrets, and Postgres URLs in Fastify logs', async () => {
            const chunks: string[] = [];
            const captureStream = new Writable({
                write(chunk, _encoding, callback) {
                    chunks.push(chunk.toString('utf8'));
                    callback();
                },
            });

            const app = buildServer({
                profile: 'hosted',
                fastifyOptions: {
                    logger: {
                        level: 'info',
                        stream: captureStream,
                    },
                },
            });

            await app.ready();

            app.log.info(
                {
                    headers: {
                        authorization: `Bearer ${FAKE_ACCESS_TOKEN}`,
                        cookie: FAKE_COOKIE,
                        'set-cookie': FAKE_COOKIE,
                    },
                    RUNTIME_HMAC_SECRET: FAKE_HMAC_SECRET,
                    ENCRYPTION_KEY: FAKE_ENCRYPTION_KEY,
                    MISTY_TOKEN: FAKE_WORKER_TOKEN,
                    client_secret: FAKE_CLIENT_SECRET,
                    refresh_token: FAKE_REFRESH_TOKEN,
                    safeField: 'visible-value',
                },
                `Connected to ${FAKE_PG_URL} with Bot ${FAKE_DISCORD_TOKEN}`,
            );

            await app.inject({
                method: 'GET',
                url: '/health/live',
                headers: {
                    authorization: `Bearer ${FAKE_ACCESS_TOKEN}`,
                    cookie: FAKE_COOKIE,
                    'x-jasper-signature': FAKE_HMAC_SECRET,
                },
            });

            await app.close();

            const fullLogOutput = chunks.join('');
            expect(fullLogOutput.length).toBeGreaterThan(0);
            expect(fullLogOutput).toContain('visible-value');
            expect(fullLogOutput).toContain(REDACTED);
            expect(fullLogOutput).not.toContain(FAKE_DISCORD_TOKEN);
            expect(fullLogOutput).not.toContain(FAKE_WORKER_TOKEN);
            expect(fullLogOutput).not.toContain(FAKE_ENCRYPTION_KEY);
            expect(fullLogOutput).not.toContain(FAKE_HMAC_SECRET);
            expect(fullLogOutput).not.toContain(FAKE_ACCESS_TOKEN);
            expect(fullLogOutput).not.toContain(FAKE_REFRESH_TOKEN);
            expect(fullLogOutput).not.toContain(FAKE_CLIENT_SECRET);
            expect(fullLogOutput).not.toContain('top-secret-session-cookie');
            expect(fullLogOutput).not.toContain(FAKE_PG_PASS);
        });
    });
});
