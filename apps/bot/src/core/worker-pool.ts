import { WorkerState } from '@jasper/types';
import { ActivityType, Client, GatewayIntentBits } from 'discord.js';

import { JASPER_WEIGHT } from '../config/afr-config.js';
import bots, { BotConfig } from '../config/bots.js';
import { loadEvents } from '../utils/event-loader.js';
import logger from './logger.js';
import hookManager from './plugins/hook-manager.js';

export interface LoginBotsOptions {
    maxAttempts?: number;
    initialDelayMs?: number;
    maxDelayMs?: number;
    workerBackgroundRetryIntervalMs?: number;
}

const DEFAULT_MAX_LOGIN_ATTEMPTS = 4;
const DEFAULT_INITIAL_RETRY_DELAY_MS = 5000;
const DEFAULT_MAX_RETRY_DELAY_MS = 60000;
const DEFAULT_WORKER_BG_RETRY_INTERVAL_MS = 60000;
const MAX_WORKER_BG_RETRY_DELAY_MS = 300000;

const NON_RETRYABLE_ERROR_CODES = new Set<string | number>([
    'TokenInvalid',
    'DisallowedIntents',
    'ShardingRequired',
    'ShardingInvalid',
    4004, // Authentication failed
    4013, // Invalid intent(s)
    4014, // Disallowed intent(s)
]);

// Registry to hold all worker states
const workers: WorkerState[] = [];

// Track per-Client event loading, login attempts, and retry cancellation across restarts/tests
const eventsLoadedClients = new WeakSet<Client>();
const loginAttemptedClients = new WeakSet<Client>();
const pendingRetryTimers = new Set<ReturnType<typeof setTimeout>>();
const pendingDelayResolvers = new Set<() => void>();
let loginGeneration = 0;

function isNonRetryableLoginError(error: unknown): boolean {
    if (typeof error !== 'object' || error === null) {
        return false;
    }
    if ('code' in error) {
        const code = error.code;
        if (
            (typeof code === 'string' || typeof code === 'number') &&
            NON_RETRYABLE_ERROR_CODES.has(code)
        ) {
            return true;
        }
    }
    if ('status' in error && (error.status === 401 || error.status === 403)) {
        return true;
    }
    return false;
}

function cancelPendingLogins(): void {
    loginGeneration += 1;
    for (const timer of pendingRetryTimers) {
        clearTimeout(timer);
    }
    pendingRetryTimers.clear();
    for (const resolve of [...pendingDelayResolvers]) {
        resolve();
    }
    pendingDelayResolvers.clear();
}

function waitWithCancellation(ms: number, generation: number): Promise<boolean> {
    if (generation !== loginGeneration) {
        return Promise.resolve(false);
    }
    if (ms <= 0) {
        return Promise.resolve(true);
    }
    return new Promise((resolve) => {
        const finish = () => {
            pendingRetryTimers.delete(timer);
            pendingDelayResolvers.delete(finish);
            resolve(generation === loginGeneration);
        };
        const timer = setTimeout(finish, ms);
        // Keep startup retry timers referenced so Node does not exit 0 during backoff
        pendingRetryTimers.add(timer);
        pendingDelayResolvers.add(finish);
    });
}

function createBotClient(botConfig: BotConfig): Client {
    const intents = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates];

    // Only the controller needs message content/guild messages for plugins/commands
    if (botConfig.role === 'controller') {
        intents.push(GatewayIntentBits.GuildMessages);
        intents.push(GatewayIntentBits.MessageContent);
    }

    const client = new Client({
        intents: intents,
    });

    // Attach role to client for event handlers to access
    // @ts-expect-error - Injecting custom property
    client.role = botConfig.role;

    // Register basic error and status logging handlers to keep track of connection issues
    if (typeof client.on === 'function') {
        client.on('error', (error) => {
            logger.error(`[${botConfig.name}] Client error: ${error.stack || error.message}`);
        });

        client.on('warn', (warning) => {
            logger.warn(`[${botConfig.name}] Client warning: ${warning}`);
        });

        client.on('shardDisconnect', (event, shardId) => {
            logger.warn(
                `[${botConfig.name}] Shard ${shardId} disconnected: Code ${event.code}, Reason: ${event.reason}`,
            );
        });

        client.on('shardReconnecting', (shardId) => {
            logger.info(`[${botConfig.name}] Shard ${shardId} is reconnecting...`);
        });

        client.on('shardResume', (shardId, replayed) => {
            logger.info(
                `[${botConfig.name}] Shard ${shardId} resumed. Replayed events: ${replayed}`,
            );
        });
    }

    return client;
}

async function ensureEventsLoaded(client: Client, workerName: string): Promise<void> {
    if (eventsLoadedClients.has(client)) {
        return;
    }
    await loadEvents(client, workerName);
    eventsLoadedClients.add(client);
}

async function destroyClientSafely(client: Client, workerName: string): Promise<void> {
    if (typeof client.destroy !== 'function') {
        return;
    }
    try {
        await client.destroy();
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn(`[workerpool] Error destroying failed client for ${workerName}: ${msg}`);
    }
}

async function rebuildWorkerClient(
    worker: WorkerState,
    botConfig: BotConfig,
    generation: number,
): Promise<Client | null> {
    const previousClient = worker.client;
    await destroyClientSafely(previousClient, worker.name);
    if (generation !== loginGeneration) {
        return null;
    }

    // Client.login() destroys WebSocketManager on failure, so retries require a fresh Client
    const nextClient = createBotClient(botConfig);
    if (previousClient.commands) {
        nextClient.commands = previousClient.commands;
    }
    worker.client = nextClient;
    return nextClient;
}

async function attemptClientLogin(
    worker: WorkerState,
    botConfig: BotConfig,
    generation: number,
): Promise<boolean> {
    if (generation !== loginGeneration) {
        return false;
    }

    if (loginAttemptedClients.has(worker.client)) {
        const rebuilt = await rebuildWorkerClient(worker, botConfig, generation);
        if (!rebuilt) {
            return false;
        }
    }

    const activeClient = worker.client;
    try {
        await ensureEventsLoaded(activeClient, worker.name);
    } catch (error) {
        // loadEvents() may have attached partial listeners before rejecting; rebuild on next retry
        loginAttemptedClients.add(activeClient);
        throw error;
    }
    if (generation !== loginGeneration) {
        return false;
    }

    loginAttemptedClients.add(activeClient);
    await activeClient.login(botConfig.token);
    if (generation !== loginGeneration) {
        await destroyClientSafely(activeClient, worker.name);
        return false;
    }

    return true;
}

function scheduleWorkerLoginRetry(
    worker: WorkerState,
    botConfig: BotConfig,
    generation: number,
    delayMs: number,
): void {
    if (generation !== loginGeneration) {
        return;
    }

    const boundedDelay = Math.max(0, Math.min(delayMs, MAX_WORKER_BG_RETRY_DELAY_MS));
    const timer = setTimeout(() => {
        pendingRetryTimers.delete(timer);
        if (generation !== loginGeneration) {
            return;
        }

        void (async () => {
            try {
                const loggedIn = await attemptClientLogin(worker, botConfig, generation);
                if (loggedIn) {
                    logger.info(`[${worker.name}] Recovered and logged in as ${worker.role}`);
                }
            } catch (error: unknown) {
                const msg = error instanceof Error ? error.message : String(error);
                if (isNonRetryableLoginError(error)) {
                    logger.error(
                        `[workerpool] Fatal background login error for ${worker.name}: ${msg}`,
                    );
                    return;
                }
                if (generation !== loginGeneration) {
                    return;
                }
                const nextDelay = Math.min(
                    Math.max(boundedDelay, 1) * 2,
                    MAX_WORKER_BG_RETRY_DELAY_MS,
                );
                logger.warn(
                    `[workerpool] Background login failed for ${worker.name}: ${msg}. Retrying in ${nextDelay}ms...`,
                );
                scheduleWorkerLoginRetry(worker, botConfig, generation, nextDelay);
            }
        })();
    }, boundedDelay);

    if (typeof timer.unref === 'function') {
        timer.unref();
    }
    pendingRetryTimers.add(timer);
}

/**
 * Create all bot clients defined in config but do not login yet
 * @returns {WorkerState[]}
 */
function createBots(): WorkerState[] {
    if (workers.length > 0) return workers;

    for (const botConfig of bots) {
        const client = createBotClient(botConfig);

        workers.push({
            name: botConfig.name,
            client: client,
            role: botConfig.role,
            busy: false,
            guildId: null,
            voiceChannelId: null,
        });
    }

    logger.info(`[workerpool] Initialized ${workers.length} bots.`);
    return workers;
}

/**
 * Login all bots with exponential backoff retries on transient failures.
 * Rejects if the controller bot fails to log in so the supervisor can restart cleanly.
 * @returns {Promise<void>}
 */
async function loginBots(options: LoginBotsOptions = {}): Promise<void> {
    const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_LOGIN_ATTEMPTS);
    const initialDelayMs = Math.max(0, options.initialDelayMs ?? DEFAULT_INITIAL_RETRY_DELAY_MS);
    const maxDelayMs = Math.max(0, options.maxDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS);
    const workerBgRetryIntervalMs = Math.max(
        0,
        options.workerBackgroundRetryIntervalMs ?? DEFAULT_WORKER_BG_RETRY_INTERVAL_MS,
    );

    cancelPendingLogins();
    const generation = loginGeneration;

    const loginPromises = bots.map(async (botConfig) => {
        const worker = workers.find((w) => w.name === botConfig.name);
        if (!worker) {
            logger.warn(
                `[workerpool] No initialized WorkerState found for configured bot "${botConfig.name}". Skipping login.`,
            );
            return;
        }

        let lastErrorMsg = 'Unknown login error';
        let nonRetryable = false;
        let attemptsMade = 0;

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            if (generation !== loginGeneration) {
                return;
            }
            attemptsMade = attempt;

            try {
                const loggedIn = await attemptClientLogin(worker, botConfig, generation);
                if (loggedIn) {
                    logger.info(
                        `[${worker.name}] Logged in as ${worker.role}${worker.role === 'controller' ? ' (Leader)' : ''}`,
                    );
                }
                return;
            } catch (error: unknown) {
                lastErrorMsg = error instanceof Error ? error.message : String(error);
                if (isNonRetryableLoginError(error)) {
                    nonRetryable = true;
                    logger.error(
                        `[workerpool] Fatal login error for ${worker.name}: ${lastErrorMsg}`,
                    );
                    break;
                }

                if (attempt < maxAttempts) {
                    const delay = Math.min(initialDelayMs * 2 ** (attempt - 1), maxDelayMs);
                    logger.warn(
                        `[workerpool] Failed to login ${worker.name} (attempt ${attempt}/${maxAttempts}): ${lastErrorMsg}. Retrying in ${delay}ms...`,
                    );
                    const shouldContinue = await waitWithCancellation(delay, generation);
                    if (!shouldContinue) {
                        return;
                    }
                } else {
                    logger.error(
                        `[workerpool] Failed to login ${worker.name} after ${attemptsMade} attempt(s): ${lastErrorMsg}`,
                    );
                }
            }
        }

        if (generation !== loginGeneration) {
            return;
        }

        if (botConfig.role === 'controller') {
            throw new Error(
                `Controller bot "${worker.name}" failed to login after ${attemptsMade} attempt(s): ${lastErrorMsg}`,
            );
        }

        if (!nonRetryable) {
            logger.warn(
                `[workerpool] Scheduling background login recovery for worker ${worker.name} in ${workerBgRetryIntervalMs}ms.`,
            );
            scheduleWorkerLoginRetry(worker, botConfig, generation, workerBgRetryIntervalMs);
        }
    });

    try {
        await Promise.all(loginPromises);
    } catch (error) {
        cancelPendingLogins();
        throw error;
    }
}

/**
 * Get the controller worker (Jasper)
 * @returns {WorkerState|undefined}
 */
function getController(): WorkerState | undefined {
    return workers.find((w) => w.role === 'controller');
}

/**
 * Find a worker already assigned to a specific voice channel
 * @param {string} guildId
 * @param {string} voiceChannelId
 * @returns {WorkerState|null}
 */
function findWorkerByVoiceChannel(guildId: string, voiceChannelId: string): WorkerState | null {
    return (
        workers.find((w) => w.guildId === guildId && w.voiceChannelId === voiceChannelId) || null
    );
}

/**
 * Select a feline using AFR (Automatic Feline Rotation) logic.
 *
 * AFR Selection Rules:
 * 1. If Jasper is eligible:
 *    - With JASPER_WEIGHT probability: select Jasper
 *    - Otherwise: randomly select from eligible non-Jasper workers
 * 2. If Jasper is not eligible:
 *    - Randomly select from eligible workers
 *
 * @param {WorkerState[]} eligibleWorkers - List of workers that are not busy
 * @returns {WorkerState} - The selected worker
 */
function selectFelineWithAFR(eligibleWorkers: WorkerState[]): WorkerState {
    // Single-pass partition: separate Jasper from other workers
    let jasper: WorkerState | undefined;
    const nonJasperWorkers: WorkerState[] = [];

    for (const worker of eligibleWorkers) {
        if (worker.role === 'controller') {
            jasper = worker;
        } else {
            nonJasperWorkers.push(worker);
        }
    }

    if (!jasper) {
        // Jasper not available, randomly select from eligible workers
        const randomIndex = Math.floor(Math.random() * eligibleWorkers.length);
        const selected = eligibleWorkers[randomIndex];
        logger.info(
            `[afr] Jasper not eligible. Randomly selected ${selected.name} from ${eligibleWorkers.length} eligible workers.`,
        );
        return selected;
    }

    // Jasper is eligible
    const roll = Math.random();

    if (roll < JASPER_WEIGHT) {
        // Select Jasper
        logger.info(`[afr] Jasper selected (roll: ${roll.toFixed(3)}, weight: ${JASPER_WEIGHT})`);
        return jasper;
    }

    // roll >= JASPER_WEIGHT, try to select a non-Jasper worker
    if (nonJasperWorkers.length === 0) {
        // No other workers available, fallback to Jasper
        logger.info(
            `[afr] No other workers available, selecting Jasper as fallback (roll: ${roll.toFixed(3)}, weight: ${JASPER_WEIGHT})`,
        );
        return jasper;
    }

    const randomIndex = Math.floor(Math.random() * nonJasperWorkers.length);
    const selected = nonJasperWorkers[randomIndex];
    logger.info(
        `[afr] Non-Jasper worker selected: ${selected.name} (roll: ${roll.toFixed(3)}, weight: ${JASPER_WEIGHT})`,
    );
    return selected;
}

/**
 * Allocate a worker for a voice channel using AFR.
 * Priority:
 * 1. Worker already in that channel (reuse existing connection).
 * 2. AFR selection from eligible (idle) workers.
 * @param {string} guildId
 * @param {string} voiceChannelId
 * @returns {WorkerState|null}
 */
function allocateWorker(guildId: string, voiceChannelId: string): WorkerState | null {
    // 1. Check if someone is already in the channel (reuse connection)
    const existing = findWorkerByVoiceChannel(guildId, voiceChannelId);
    if (existing) {
        logger.info(`[workerpool] Reusing ${existing.name} already in channel ${voiceChannelId}`);
        return existing;
    }

    // 2. Get all eligible (non-busy and ready) workers
    const eligibleWorkers = workers.filter((w) => !w.busy && w.client.isReady());

    if (eligibleWorkers.length === 0) {
        // Everyone is busy
        logger.warn('[workerpool] All workers are busy, cannot allocate');
        return null;
    }

    // 3. Use AFR to select a worker
    const selected = selectFelineWithAFR(eligibleWorkers);

    // CRITICAL: Mark as busy immediately to prevent race conditions
    setWorkerBusy(selected, guildId, voiceChannelId);

    return selected;
}

/**
 * Mark a worker as busy in a channel
 * @param {WorkerState} worker
 * @param {string} guildId
 * @param {string} voiceChannelId
 */
function setWorkerBusy(worker: WorkerState, guildId: string, voiceChannelId: string): void {
    worker.busy = true;
    worker.guildId = guildId;
    worker.voiceChannelId = voiceChannelId;
    logger.info(
        `[workerpool] ${worker.name} assigned to guild ${guildId} channel ${voiceChannelId}`,
    );

    // Update worker presence to reflect busy status
    if (worker.role === 'worker') {
        worker.client.user?.setPresence({
            activities: [{ name: 'Playing music...', type: ActivityType.Custom }],
            status: 'online',
        });
    } else if (worker.role === 'controller') {
        // Jasper gets a special status when busy
        worker.client.user?.setPresence({
            activities: [{ name: 'Conducting the orchestra', type: ActivityType.Custom }],
            status: 'online',
        });
    }

    // Hook: WORKER_ASSIGNED
    hookManager.trigger('WORKER_ASSIGNED', { worker, guildId, voiceChannelId });
}

/**
 * Release a worker (mark as idle)
 * @param {string} voiceChannelId
 */
function releaseWorker(voiceChannelId: string): void {
    const worker = workers.find((w) => w.voiceChannelId === voiceChannelId);
    if (worker) {
        logger.info(`[workerpool] ${worker.name} released from channel ${voiceChannelId}`);
        worker.busy = false;
        worker.guildId = null;
        worker.voiceChannelId = null;

        // Reset worker presence to idle status
        if (worker.role === 'worker') {
            worker.client.user?.setPresence({
                activities: [{ name: 'Waiting for tasks...', type: ActivityType.Custom }],
                status: 'idle',
            });
        } else if (worker.role === 'controller') {
            // Reset Jasper's presence when idle
            worker.client.user?.setPresence({
                activities: [{ name: 'Managing the Heavenly Council', type: ActivityType.Custom }],
                status: 'online',
            });
        }
    }
}

/**
 * Release all workers to idle state
 */
function releaseAllWorkers(): void {
    cancelPendingLogins();
    for (const worker of workers) {
        worker.busy = false;
        worker.guildId = null;
        worker.voiceChannelId = null;

        // Reset each worker's presence to idle status
        if (worker.role === 'worker') {
            worker.client.user?.setPresence({
                activities: [{ name: 'Waiting for tasks...', type: ActivityType.Custom }],
                status: 'idle',
            });
        } else if (worker.role === 'controller') {
            worker.client.user?.setPresence({
                activities: [{ name: 'Managing the Heavenly Council', type: ActivityType.Custom }],
                status: 'online',
            });
        }
    }
    logger.info('[workerpool] All workers released to idle state');
}

export default {
    createBots,
    loginBots,
    cancelPendingLogins,
    getController,
    allocateWorker,
    findWorkerByVoiceChannel,
    setWorkerBusy,
    releaseWorker,
    getWorkers: (): WorkerState[] => [...workers], // Return a copy for inspection
    releaseAllWorkers,
};
