import { Client } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadEvents } from '../../utils/event-loader.js';
import logger from '../logger.js';
import workerPool from '../worker-pool.js';

// Mocks
vi.mock('../logger.js', () => ({
    default: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
    },
}));

vi.mock('../../utils/event-loader.js', () => ({
    loadEvents: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('discord.js', () => {
    const MockClient = vi.fn();
    MockClient.prototype.login = vi.fn().mockResolvedValue('token');
    MockClient.prototype.destroy = vi.fn().mockResolvedValue(undefined);
    MockClient.prototype.user = {
        setPresence: vi.fn(),
    };
    MockClient.prototype.isReady = vi.fn().mockReturnValue(true);

    return {
        Client: MockClient,
        GatewayIntentBits: {
            Guilds: 1,
            GuildVoiceStates: 2,
            GuildMessages: 4,
            MessageContent: 8,
        },
        ActivityType: {
            Custom: 4,
        },
    };
});

// Mock configuration
vi.mock('../../config/bots.js', () => ({
    default: [
        { name: 'Jasper', role: 'controller', token: 'jasper-token' },
        { name: 'Misty', role: 'worker', token: 'misty-token' },
        { name: 'Tuki', role: 'worker', token: 'tuki-token' },
    ],
}));

vi.mock('../../config/afr-config.js', () => ({
    JASPER_WEIGHT: 0.5,
}));

describe('WorkerPool', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        // Reset workers state and cancel any pending retry timers
        workerPool.releaseAllWorkers();
    });

    afterEach(() => {
        workerPool.cancelPendingLogins();
        vi.mocked(Client.prototype.login).mockReset();
        vi.mocked(Client.prototype.login).mockResolvedValue('token');
    });

    it('should create bots based on config', () => {
        const workers = workerPool.createBots();
        expect(workers).toHaveLength(3);
        expect(workers.find((w) => w.name === 'Jasper')?.role).toBe('controller');
        expect(workers.find((w) => w.name === 'Misty')?.role).toBe('worker');
    });

    it('should never expose token on WorkerState objects', () => {
        const workers = workerPool.createBots();
        for (const worker of workers) {
            // @ts-expect-error - token should not exist on WorkerState
            expect(worker.token).toBeUndefined();
        }
    });

    it('should get the controller', () => {
        workerPool.createBots();
        const controller = workerPool.getController();
        expect(controller).toBeDefined();
        expect(controller?.name).toBe('Jasper');
    });

    it('should allocate a worker', () => {
        workerPool.createBots();
        const worker = workerPool.allocateWorker('guild-1', 'voice-1');
        expect(worker).toBeDefined();
        expect(worker?.busy).toBe(true);
        expect(worker?.guildId).toBe('guild-1');
        expect(worker?.voiceChannelId).toBe('voice-1');
    });

    it('should reuse existing worker in the same channel', () => {
        workerPool.createBots();
        const worker1 = workerPool.allocateWorker('guild-1', 'voice-1');
        const worker2 = workerPool.allocateWorker('guild-1', 'voice-1');
        expect(worker1).toBe(worker2);
    });

    it('should release a worker', () => {
        workerPool.createBots();
        workerPool.allocateWorker('guild-1', 'voice-1');
        workerPool.releaseWorker('voice-1');

        const workers = workerPool.getWorkers();
        const worker = workers.find((w) => w.voiceChannelId === 'voice-1');
        expect(worker).toBeUndefined(); // Should not find any worker with that voice channel

        // Check if any worker is busy
        const busyWorker = workers.find((w) => w.busy);
        expect(busyWorker).toBeUndefined();
    });

    it('should login all bots', async () => {
        workerPool.createBots();
        await workerPool.loginBots();
        // Check if login was called on clients (need access to client mocks, but difficult here without exposing them)
        // We can check logger instead
        expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Logged in as'));
    });

    it('should retry transient login failures and rebuild client while preserving commands', async () => {
        workerPool.createBots();
        const controller = workerPool.getController()!;
        const initialClient = controller.client;
        const mockCommands = { get: vi.fn() } as unknown as Client['commands'];
        initialClient.commands = mockCommands;

        const loginMock = vi.mocked(Client.prototype.login);
        loginMock
            .mockRejectedValueOnce(new Error('Connect Timeout Error'))
            .mockResolvedValue('token');

        await workerPool.loginBots({ maxAttempts: 3, initialDelayMs: 1, maxDelayMs: 5 });

        expect(controller.client).not.toBe(initialClient);
        expect(vi.mocked(initialClient.destroy).mock.contexts).toContain(initialClient);
        expect(controller.client.commands).toBe(mockCommands);
        const jasperLoadedClients = vi
            .mocked(loadEvents)
            .mock.calls.filter(([, name]) => name === 'Jasper')
            .map(([client]) => client);
        expect(jasperLoadedClients).toHaveLength(2);
        expect(new Set(jasperLoadedClients).size).toBe(2);
        expect(jasperLoadedClients[1]).toBe(controller.client);
        expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining('Failed to login Jasper (attempt 1/3)'),
        );
    });

    it('should rebuild a previously failed client on the first attempt of a subsequent loginBots call', async () => {
        workerPool.createBots();
        const controller = workerPool.getController()!;

        vi.mocked(Client.prototype.login).mockRejectedValue(new Error('Connect Timeout Error'));
        await expect(
            workerPool.loginBots({ maxAttempts: 1, initialDelayMs: 1, maxDelayMs: 5 }),
        ).rejects.toThrow('Controller bot "Jasper" failed to login after 1 attempt(s)');

        const failedClient = controller.client;
        vi.mocked(Client.prototype.login).mockResolvedValue('token');

        await workerPool.loginBots({ maxAttempts: 1, initialDelayMs: 1, maxDelayMs: 5 });

        expect(controller.client).not.toBe(failedClient);
        expect(failedClient.destroy).toHaveBeenCalled();
    });

    it('should reject when controller login exhausts retries so supervisor can restart', async () => {
        workerPool.createBots();
        vi.mocked(Client.prototype.login).mockRejectedValue(new Error('Connect Timeout Error'));

        await expect(
            workerPool.loginBots({ maxAttempts: 2, initialDelayMs: 1, maxDelayMs: 5 }),
        ).rejects.toThrow('Controller bot "Jasper" failed to login after 2 attempt(s)');
    });

    it.each([
        { label: 'TokenInvalid code', errorProps: { code: 'TokenInvalid' } },
        { label: 'numeric close code 4004', errorProps: { code: 4004 } },
        { label: 'HTTP status 401', errorProps: { status: 401 } },
        { label: 'HTTP status 403', errorProps: { status: 403 } },
    ])(
        'should fail immediately without retrying on non-retryable auth errors ($label)',
        async ({ errorProps }) => {
            workerPool.createBots();
            const authError = Object.assign(new Error('Fatal auth error'), errorProps);
            const loginMock = vi.mocked(Client.prototype.login);
            loginMock.mockImplementation(function (this: Client, token?: string) {
                if (token === 'jasper-token') {
                    return Promise.reject(authError);
                }
                return Promise.resolve('token');
            });

            await expect(
                workerPool.loginBots({ maxAttempts: 4, initialDelayMs: 5000, maxDelayMs: 5000 }),
            ).rejects.toThrow('Controller bot "Jasper" failed to login after 1 attempt(s)');
            expect(logger.error).toHaveBeenCalledWith(
                expect.stringContaining('Fatal login error for Jasper'),
            );
        },
    );

    it('should cancel pending worker background recovery when controller startup fails', async () => {
        workerPool.createBots();
        vi.mocked(Client.prototype.login).mockImplementation(async function (
            this: Client,
            token?: string,
        ) {
            if (token === 'jasper-token') {
                await new Promise((resolve) => setTimeout(resolve, 25));
            }
            throw new Error('Connect Timeout Error');
        });

        await expect(
            workerPool.loginBots({
                maxAttempts: 1,
                initialDelayMs: 1,
                maxDelayMs: 5,
                workerBackgroundRetryIntervalMs: 10,
            }),
        ).rejects.toThrow('Controller bot "Jasper" failed to login after 1 attempt(s)');

        await new Promise((resolve) => setTimeout(resolve, 35));
        expect(logger.info).not.toHaveBeenCalledWith(
            expect.stringContaining('Recovered and logged in as worker'),
        );
    });

    it('should schedule background recovery when a non-controller worker fails startup login', async () => {
        workerPool.createBots();
        const workers = workerPool.getWorkers();
        const misty = workers.find((w) => w.name === 'Misty')!;
        const initialMistyClient = misty.client;

        let mistyAttempts = 0;
        vi.mocked(Client.prototype.login).mockImplementation(function (
            this: Client,
            token?: string,
        ) {
            if (token === 'misty-token') {
                mistyAttempts += 1;
                if (mistyAttempts <= 2) {
                    return Promise.reject(new Error('Connect Timeout Error'));
                }
            }
            return Promise.resolve('token');
        });

        await workerPool.loginBots({
            maxAttempts: 2,
            initialDelayMs: 1,
            maxDelayMs: 5,
            workerBackgroundRetryIntervalMs: 5,
        });

        expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining('Scheduling background login recovery for worker Misty'),
        );

        await vi.waitFor(() => {
            expect(logger.info).toHaveBeenCalledWith(
                expect.stringContaining('[Misty] Recovered and logged in as worker'),
            );
        });
        expect(misty.client).not.toBe(initialMistyClient);
    });

    it('should abort pending retry timers when cancelPendingLogins is called', async () => {
        workerPool.createBots();
        vi.mocked(Client.prototype.login).mockRejectedValueOnce(new Error('Connect Timeout Error'));

        const loginPromise = workerPool.loginBots({
            maxAttempts: 3,
            initialDelayMs: 5000,
            maxDelayMs: 5000,
        });

        await new Promise((resolve) => setTimeout(resolve, 10));
        workerPool.cancelPendingLogins();
        await expect(loginPromise).resolves.toBeUndefined();
    });

    it('should keep startup retry timers referenced while unreferencing background worker retry timers', async () => {
        workerPool.createBots();

        const capturedTimers: Array<{
            ms: number | undefined;
            unrefSpy: ReturnType<typeof vi.spyOn>;
            hasRefAfterSchedule: boolean;
        }> = [];
        const realSetTimeout = globalThis.setTimeout;
        const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
            callback: (...args: unknown[]) => void,
            ms?: number,
            ...args: unknown[]
        ) => {
            const timer = realSetTimeout(callback, ms, ...args);
            const entry = {
                ms,
                unrefSpy: vi.spyOn(timer, 'unref'),
                hasRefAfterSchedule: true,
            };
            capturedTimers.push(entry);
            queueMicrotask(() => {
                if (typeof timer.hasRef === 'function') {
                    entry.hasRefAfterSchedule = timer.hasRef();
                }
            });
            return timer;
        }) as typeof setTimeout);

        try {
            let mistyAttempts = 0;
            vi.mocked(Client.prototype.login).mockImplementation(function (
                this: Client,
                token?: string,
            ) {
                if (token === 'misty-token') {
                    mistyAttempts += 1;
                    if (mistyAttempts <= 2) {
                        return Promise.reject(new Error('Connect Timeout Error'));
                    }
                }
                return Promise.resolve('token');
            });

            await workerPool.loginBots({
                maxAttempts: 2,
                initialDelayMs: 17,
                maxDelayMs: 17,
                workerBackgroundRetryIntervalMs: 37,
            });

            // Flush microtasks queued after timer scheduling
            await Promise.resolve();

            const startupTimer = capturedTimers.find((entry) => entry.ms === 17);
            const bgTimer = capturedTimers.find((entry) => entry.ms === 37);

            expect(startupTimer).toBeDefined();
            expect(startupTimer!.unrefSpy).not.toHaveBeenCalled();
            expect(startupTimer!.hasRefAfterSchedule).toBe(true);

            expect(bgTimer).toBeDefined();
            expect(bgTimer!.unrefSpy).toHaveBeenCalledTimes(1);
            expect(bgTimer!.hasRefAfterSchedule).toBe(false);

            workerPool.cancelPendingLogins();
        } finally {
            setTimeoutSpy.mockRestore();
        }
    });

    it('should rebuild the client and retry loadEvents when ensureEventsLoaded fails', async () => {
        workerPool.createBots();
        const controller = workerPool.getController()!;
        const initialClient = controller.client;
        const mockCommands = { get: vi.fn() } as unknown as Client['commands'];
        initialClient.commands = mockCommands;

        let jasperLoadCalls = 0;
        vi.mocked(loadEvents).mockImplementation(async (_client, workerName) => {
            if (workerName === 'Jasper') {
                jasperLoadCalls += 1;
                if (jasperLoadCalls === 1) {
                    throw new Error('Failed to read events directory');
                }
            }
        });

        try {
            await workerPool.loginBots({ maxAttempts: 3, initialDelayMs: 1, maxDelayMs: 5 });

            expect(controller.client).not.toBe(initialClient);
            expect(vi.mocked(initialClient.destroy).mock.contexts).toContain(initialClient);
            expect(controller.client.commands).toBe(mockCommands);

            const jasperLoadedClients = vi
                .mocked(loadEvents)
                .mock.calls.filter(([, name]) => name === 'Jasper')
                .map(([client]) => client);
            expect(jasperLoadedClients).toHaveLength(2);
            expect(new Set(jasperLoadedClients).size).toBe(2);
            // The exact client whose loadEvents() threw must be destroyed and rebuilt on retry
            expect(vi.mocked(jasperLoadedClients[0].destroy).mock.contexts).toContain(
                jasperLoadedClients[0],
            );
            expect(jasperLoadedClients[1]).toBe(controller.client);
            expect(logger.warn).toHaveBeenCalledWith(
                expect.stringContaining('Failed to login Jasper (attempt 1/3)'),
            );
        } finally {
            vi.mocked(loadEvents).mockReset();
            vi.mocked(loadEvents).mockResolvedValue(undefined);
        }
    });
});
