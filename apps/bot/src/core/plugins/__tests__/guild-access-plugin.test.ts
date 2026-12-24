import {
    DisposalHandle,
    GuildAccessPolicy,
    GuildInstallationContext,
    Plugin,
    PluginManifest,
    Queue,
} from '@jasper/types';
import { Client } from 'discord.js';
import { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    LocalGuildAccessPolicy,
    checkGuildAccess,
    getGuildAccessPolicy,
    resetGuildAccessPolicy,
} from '../../access-policy.js';
import { playSong } from '../../audio/playback-engine.js';
import hookManager from '../hook-manager.js';
import { PluginManager } from '../plugin-manager.js';
import { validatePluginManifest } from '../plugin-manifest.js';

vi.mock('../../worker-pool.js', () => ({
    default: {
        getWorkers: vi.fn().mockReturnValue([
            {
                name: 'worker-1',
                role: 'controller',
                client: {
                    isReady: () => true,
                    guilds: { cache: new Map() },
                },
                busy: false,
                guildId: null,
                voiceChannelId: null,
            },
        ]),
        allocateWorker: vi.fn(),
        releaseWorker: vi.fn(),
    },
}));

vi.mock('../../db/index.js', () => ({
    default: {
        getPluginData: vi.fn().mockResolvedValue(null),
        setPluginData: vi.fn().mockResolvedValue(undefined),
        deletePluginData: vi.fn().mockResolvedValue(undefined),
        clearPluginData: vi.fn().mockResolvedValue(undefined),
        getAllPluginMeta: vi.fn().mockResolvedValue([]),
        isPluginEnabled: vi.fn().mockResolvedValue(true),
        setPluginEnabled: vi.fn().mockResolvedValue(undefined),
        deletePluginMeta: vi.fn().mockResolvedValue(undefined),
    },
}));

function createAllowlistPolicy(allowedGuildIds: ReadonlySet<string>): GuildAccessPolicy {
    return {
        async resolve(guildId: string): Promise<GuildInstallationContext | null> {
            if (!allowedGuildIds.has(guildId)) {
                return null;
            }
            return {
                guildId,
                installationId: `hosted:${guildId}`,
                state: 'active',
                admissionRevision: 1,
                admissionExpiresAt: new Date(Date.now() + 60_000),
                configRevision: 1,
                enabledWorkerIds: new Set(['worker-1']),
                enabledPluginIds: new Set<string>(),
                jasperWeight: 1,
            };
        },
        mayStartWork(context: GuildInstallationContext): boolean {
            return (
                context.state === 'active' &&
                context.admissionExpiresAt !== undefined &&
                context.admissionExpiresAt.getTime() > Date.now()
            );
        },
    };
}

describe('PluginContext GuildAccessPolicy & Strict Manifest Validation', () => {
    let pluginManager: PluginManager;
    let mockClient: Client;
    let mockServer: FastifyInstance;

    beforeEach(() => {
        resetGuildAccessPolicy();
        pluginManager = new PluginManager();
        mockClient = new Client({ intents: [] });
        mockClient.commands = new Map() as unknown as Client['commands'];
        mockServer = { register: vi.fn() } as unknown as FastifyInstance;
        pluginManager.init(mockClient, mockServer);
    });

    afterEach(async () => {
        resetGuildAccessPolicy();
        hookManager.clear();
        vi.clearAllMocks();
    });

    describe('registerGuildAccessPolicy via PluginContext', () => {
        it('allows a plugin with installation:runtime to register a fail-closed policy and restores default on unload', async () => {
            const policy = createAllowlistPolicy(new Set(['guild-allowed']));
            const prePlaySpy = vi.fn();
            hookManager.register('PRE_MUSIC_PLAY', prePlaySpy);

            const adapterPlugin: Plugin = {
                name: 'runtime-adapter-test',
                version: '1.0.0',
                onLoad: async (context) => {
                    context.registerGuildAccessPolicy(policy);
                },
                onUnload: vi.fn(),
            };

            const metadata: PluginManifest = {
                id: 'runtime-adapter-test',
                name: 'Runtime Adapter Test',
                version: '1.0.0',
                sdkVersion: '^1.0.0',
                capabilities: ['installation:runtime'],
            };

            await pluginManager.registerPlugin(adapterPlugin, metadata, '/tmp/runtime-adapter');
            expect(getGuildAccessPolicy()).toBe(policy);

            // Admitted guild passes
            const allowed = await checkGuildAccess('guild-allowed');
            expect(allowed).not.toBeNull();
            expect(allowed?.installationId).toBe('hosted:guild-allowed');

            // Unauthorized guild fails closed in checkGuildAccess
            expect(await checkGuildAccess('guild-denied')).toBeNull();

            // Unauthorized guild fails closed in playSong before PRE_MUSIC_PLAY or streaming
            const deniedQueue = {
                voiceChannelId: 'vc-denied',
                guildId: 'guild-denied',
                textChannel: null,
                songs: [
                    {
                        title: 'Blocked Track',
                        url: 'https://example.com/track.mp3',
                        durationInSec: 120,
                        requestedBy: 'user-1',
                        requesterId: 'user-1',
                    },
                ],
                nowPlaying: null,
                autoplay: false,
                idleTimeout: null,
                stopping: false,
            } as unknown as Queue;

            await playSong(deniedQueue);
            expect(prePlaySpy).not.toHaveBeenCalled();

            // Unloading the plugin automatically restores default LocalGuildAccessPolicy
            await pluginManager.unloadPlugin('runtime-adapter-test');
            expect(getGuildAccessPolicy()).toBeInstanceOf(LocalGuildAccessPolicy);
            expect(await checkGuildAccess('guild-denied')).not.toBeNull();
        });

        it('restores default policy immediately on manual handle.dispose() and is idempotent', async () => {
            const policy = createAllowlistPolicy(new Set(['guild-only']));
            let handle: DisposalHandle | null = null;

            const plugin: Plugin = {
                name: 'disposable-policy-plugin',
                version: '1.0.0',
                onLoad: async (context) => {
                    handle = context.registerGuildAccessPolicy(policy);
                },
                onUnload: vi.fn(),
            };

            const metadata: PluginManifest = {
                id: 'disposable-policy-plugin',
                name: 'Disposable Policy Plugin',
                version: '1.0.0',
                capabilities: ['installation:runtime'],
            };

            await pluginManager.registerPlugin(plugin, metadata, '/tmp/disposable');
            expect(getGuildAccessPolicy()).toBe(policy);
            expect(await checkGuildAccess('guild-other')).toBeNull();

            expect(handle).not.toBeNull();
            handle!.dispose();
            handle!.dispose(); // idempotent

            expect(getGuildAccessPolicy()).toBeInstanceOf(LocalGuildAccessPolicy);
            expect(await checkGuildAccess('guild-other')).not.toBeNull();
        });

        it('denies playAudio fail-closed when active GuildAccessPolicy rejects the guild', async () => {
            const policy = createAllowlistPolicy(new Set(['guild-allowed']));
            let playAudioFn:
                | ((params: {
                      voiceChannelId: string;
                      guildId: string;
                      audioPath: string;
                      requesterId: string;
                  }) => Promise<void>)
                | null = null;

            const plugin: Plugin = {
                name: 'audio-policy-plugin',
                version: '1.0.0',
                onLoad: async (context) => {
                    context.registerGuildAccessPolicy(policy);
                    playAudioFn = context.playAudio;
                },
                onUnload: vi.fn(),
            };

            const metadata: PluginManifest = {
                id: 'audio-policy-plugin',
                name: 'Audio Policy Plugin',
                version: '1.0.0',
                capabilities: ['installation:runtime', 'audio:play'],
            };

            await pluginManager.registerPlugin(plugin, metadata, '/tmp/audio-policy');
            await expect(
                playAudioFn!({
                    voiceChannelId: 'vc-1',
                    guildId: 'guild-denied',
                    audioPath: '/tmp/clip.mp3',
                    requesterId: 'user-1',
                }),
            ).rejects.toThrow(/Access denied: Guild guild-denied/);
        });

        it('throws Capability denied when installation:runtime capability is missing', async () => {
            const policy = createAllowlistPolicy(new Set());

            const pluginWithoutCap: Plugin = {
                name: 'no-install-cap',
                version: '1.0.0',
                onLoad: async (context) => {
                    context.registerGuildAccessPolicy(policy);
                },
                onUnload: vi.fn(),
            };

            const versionedMeta: PluginManifest = {
                id: 'no-install-cap',
                name: 'No Install Cap',
                version: '1.0.0',
                capabilities: ['hooks:subscribe'],
            };

            await expect(
                pluginManager.registerPlugin(pluginWithoutCap, versionedMeta, '/tmp/no-cap'),
            ).rejects.toThrow(
                /Capability denied: Plugin does not declare capability 'installation:runtime'/,
            );

            // Legacy plugins omitting capabilities must also be rejected for privileged capability
            const legacyMeta: PluginManifest = {
                id: 'legacy-no-install-cap',
                name: 'Legacy No Install Cap',
                version: '1.0.0',
            };

            await expect(
                pluginManager.registerPlugin(pluginWithoutCap, legacyMeta, '/tmp/legacy-no-cap'),
            ).rejects.toThrow(
                /Capability denied: Plugin does not declare capability 'installation:runtime'/,
            );

            expect(getGuildAccessPolicy()).toBeInstanceOf(LocalGuildAccessPolicy);
        });

        it('rolls back registered policy if onLoad throws after registering it', async () => {
            const policy = createAllowlistPolicy(new Set());

            const failingPlugin: Plugin = {
                name: 'failing-adapter',
                version: '1.0.0',
                onLoad: async (context) => {
                    context.registerGuildAccessPolicy(policy);
                    throw new Error('Simulated init failure');
                },
                onUnload: vi.fn(),
            };

            const metadata: PluginManifest = {
                id: 'failing-adapter',
                name: 'Failing Adapter',
                version: '1.0.0',
                capabilities: ['installation:runtime'],
            };

            await expect(
                pluginManager.registerPlugin(failingPlugin, metadata, '/tmp/failing'),
            ).rejects.toThrow('Simulated init failure');

            expect(getGuildAccessPolicy()).toBeInstanceOf(LocalGuildAccessPolicy);
        });
    });

    describe('Tightened manifest validation', () => {
        it('rejects unknown capability names such as guild:access and runtime:observe', () => {
            const result = validatePluginManifest(
                {
                    id: 'runtime-adapter',
                    name: 'Hosted Runtime Adapter',
                    version: '0.1.0',
                    capabilities: ['guild:access', 'runtime:observe'],
                },
                '1.0.0',
                true,
            );

            expect(result.valid).toBe(false);
            expect(result.errors.some((e) => e.includes("Unknown capability 'guild:access'"))).toBe(
                true,
            );
            expect(
                result.errors.some((e) => e.includes("Unknown capability 'runtime:observe'")),
            ).toBe(true);
        });

        it('rejects malformed sdkVersion, runtimeProfiles, web.pages, and web.widgets', () => {
            const result = validatePluginManifest(
                {
                    id: 'broken-web-plugin',
                    name: 'Broken Web Plugin',
                    version: '1.0.0',
                    sdkVersion: 'not-a-semver-range',
                    runtimeProfiles: ['enterprise'],
                    web: {
                        entry: '../escape.tsx',
                        pages: [{ path: 'no-leading-slash', component: '', title: '' }],
                        widgets: [{ id: 'w1', slot: 'main', component: 'W', priority: 10 }],
                    },
                },
                '1.0.0',
                true,
            );

            expect(result.valid).toBe(false);
            expect(
                result.errors.some((e) => e.includes("Invalid semver range in 'sdkVersion'")),
            ).toBe(true);
            expect(
                result.errors.some((e) => e.includes("Invalid runtimeProfile 'enterprise'")),
            ).toBe(true);
            expect(result.errors.some((e) => e.includes('Invalid web entry path'))).toBe(true);
            expect(result.errors.some((e) => e.includes("Field 'web.pages[0].id'"))).toBe(true);
            expect(result.errors.some((e) => e.includes("Field 'web.pages[0].path'"))).toBe(true);
            expect(result.errors.some((e) => e.includes("Field 'web.pages[0].component'"))).toBe(
                true,
            );
            expect(result.errors.some((e) => e.includes("Field 'web.pages[0].title'"))).toBe(true);
            expect(result.errors.some((e) => e.includes("Field 'web.widgets[0].order'"))).toBe(
                true,
            );
        });

        it('accepts valid web.pages when optional title is omitted', () => {
            const result = validatePluginManifest(
                {
                    id: 'garage-band',
                    name: 'Garage Band',
                    version: '1.0.6',
                    jasperVersion: '^1.0.0',
                    entry: 'index.ts',
                    web: {
                        entry: 'web/index.tsx',
                        pages: [
                            {
                                id: 'garage-band-page',
                                path: '/plugins/garage-band',
                                component: 'PluginPage',
                            },
                        ],
                    },
                },
                '1.0.0',
                true,
            );

            expect(result.valid).toBe(true);
            expect(result.errors).toHaveLength(0);
        });
    });
});
