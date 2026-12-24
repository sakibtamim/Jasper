import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SqliteAdapter } from '../sqlite-adapter.js';

describe('Cross-Tenant DB Isolation (Real SQLite Adapter)', () => {
    let tempDir: string;
    let dbPath: string;
    let adapter: SqliteAdapter;

    const INST_A = 'inst-tenant-alpha';
    const INST_B = 'inst-tenant-beta';

    beforeEach(async () => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jasper-tenant-isolation-'));
        dbPath = path.join(tempDir, 'tenant-isolation.db');
        adapter = new SqliteAdapter(dbPath);
        await adapter.init({ profile: 'self-hosted' });
    });

    afterEach(async () => {
        await adapter.close();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    describe('plays table isolation', () => {
        it('prevents Installation A from reading, listing, or mutating Installation B plays', async () => {
            const sharedSongUrl = 'https://example.com/shared-track';
            const sharedUserId = 'user-shared-1';
            const sharedChannelId = 'channel-shared-1';
            const sharedBotName = 'JasperWorker';

            await adapter.trackPlay({
                userId: sharedUserId,
                guildId: 'guild-a',
                channelId: sharedChannelId,
                botName: sharedBotName,
                songTitle: 'Alpha Private Track',
                songUrl: sharedSongUrl,
                duration: 120,
                playedAt: new Date('2026-01-01T00:00:00Z'),
                installationId: INST_A,
            });

            await adapter.trackPlay({
                userId: sharedUserId,
                guildId: 'guild-b',
                channelId: sharedChannelId,
                botName: sharedBotName,
                songTitle: 'Beta Private Track',
                songUrl: sharedSongUrl,
                duration: 240,
                playedAt: new Date('2026-01-02T00:00:00Z'),
                installationId: INST_B,
            });

            await adapter.trackPlay({
                userId: 'user-beta-only',
                guildId: 'guild-b',
                channelId: 'channel-beta-only',
                botName: 'BetaBot',
                songTitle: 'Beta Exclusive Track',
                songUrl: 'https://example.com/beta-exclusive',
                duration: 300,
                playedAt: new Date('2026-01-03T00:00:00Z'),
                installationId: INST_B,
            });

            // Installation A reads and lists only its own plays
            const songsA = await adapter.getTopSongs(10, INST_A);
            expect(songsA).toHaveLength(1);
            expect(songsA[0].songTitle).toBe('Alpha Private Track');
            expect(songsA[0].totalDuration).toBe(120);

            const usersA = await adapter.getTopUsers(10, INST_A);
            expect(usersA.map((u) => u.userId)).toEqual([sharedUserId]);
            expect(usersA[0].playCount).toBe(1);

            const channelsA = await adapter.getTopChannels(10, INST_A);
            expect(channelsA).toHaveLength(1);
            expect(channelsA[0].guildId).toBe('guild-a');

            const botsA = await adapter.getTopBots(10, INST_A);
            expect(botsA).toEqual([{ botName: sharedBotName, playCount: 1 }]);

            const statsA = await adapter.getGlobalStats(INST_A);
            expect(statsA).toEqual({ totalPlays: 1, totalDuration: 120 });

            // Installation A attempts scoped deletions using shared identifiers and Beta-only identifiers
            await adapter.deletePlaysForSong(sharedSongUrl, INST_A);
            await adapter.deletePlaysForSong('https://example.com/beta-exclusive', INST_A);
            await adapter.deletePlaysForUser(sharedUserId, INST_A);
            await adapter.deletePlaysForUser('user-beta-only', INST_A);
            await adapter.deletePlaysForChannel(sharedChannelId, INST_A);
            await adapter.deletePlaysForChannel('channel-beta-only', INST_A);
            await adapter.deletePlaysForBot(sharedBotName, INST_A);
            await adapter.deletePlaysForBot('BetaBot', INST_A);

            // Installation A plays are gone, Installation B plays are completely untouched
            expect(await adapter.getGlobalStats(INST_A)).toEqual({
                totalPlays: 0,
                totalDuration: 0,
            });
            expect(await adapter.getTopSongs(10, INST_A)).toEqual([]);

            const statsB = await adapter.getGlobalStats(INST_B);
            expect(statsB).toEqual({ totalPlays: 2, totalDuration: 540 });

            const songsB = await adapter.getTopSongs(10, INST_B);
            expect(songsB).toHaveLength(2);
            expect(songsB.map((s) => s.songTitle).sort()).toEqual([
                'Beta Exclusive Track',
                'Beta Private Track',
            ]);
        });
    });

    describe('plugin_storage table isolation', () => {
        it('prevents Installation A from reading, overwriting, deleting, or clearing Installation B plugin data', async () => {
            await adapter.setPluginData('garage-band', 'config', { volume: 0.4 }, INST_A);
            await adapter.setPluginData('garage-band', 'config', { volume: 0.9 }, INST_B);
            await adapter.setPluginData('garage-band', 'secret-key', 'beta-only-value', INST_B);

            // Installation A cannot read Installation B keys
            expect(await adapter.getPluginData('garage-band', 'config', INST_A)).toEqual({
                volume: 0.4,
            });
            expect(await adapter.getPluginData('garage-band', 'secret-key', INST_A)).toBeNull();

            // Installation A overwriting the same key does not affect Installation B
            await adapter.setPluginData('garage-band', 'config', { volume: 0.1 }, INST_A);
            expect(await adapter.getPluginData('garage-band', 'config', INST_B)).toEqual({
                volume: 0.9,
            });

            // Installation A deleting Beta's key has no effect on Installation B
            await adapter.deletePluginData('garage-band', 'secret-key', INST_A);
            expect(await adapter.getPluginData('garage-band', 'secret-key', INST_B)).toBe(
                'beta-only-value',
            );

            // Installation A clearing its plugin storage leaves Installation B intact
            await adapter.clearPluginData('garage-band', INST_A);
            expect(await adapter.getPluginData('garage-band', 'config', INST_A)).toBeNull();
            expect(await adapter.getPluginData('garage-band', 'config', INST_B)).toEqual({
                volume: 0.9,
            });
            expect(await adapter.getPluginData('garage-band', 'secret-key', INST_B)).toBe(
                'beta-only-value',
            );
        });
    });

    describe('plugin_meta table isolation', () => {
        it('prevents Installation A from reading, listing, toggling, or deleting Installation B plugin metadata', async () => {
            await adapter.setPluginEnabled('garage-band', true, INST_A);
            await adapter.setPluginEnabled('garage-band', false, INST_B);
            await adapter.setPluginEnabled('beta-only-plugin', true, INST_B);
            await adapter.setPluginEnabled('self-hosted-plugin', true);

            // Scoped reads
            expect(await adapter.isPluginEnabled('garage-band', INST_A)).toBe(true);
            expect(await adapter.isPluginEnabled('garage-band', INST_B)).toBe(false);
            expect(await adapter.isPluginEnabled('beta-only-plugin', INST_A)).toBeNull();
            expect(await adapter.isPluginEnabled('self-hosted-plugin', INST_A)).toBeNull();

            // Scoped lists never leak rows across tenants or default scope
            expect(await adapter.getAllPluginMeta(INST_A)).toEqual([
                { pluginId: 'garage-band', enabled: true },
            ]);
            expect(
                (await adapter.getAllPluginMeta(INST_B)).sort((a, b) =>
                    a.pluginId.localeCompare(b.pluginId),
                ),
            ).toEqual([
                { pluginId: 'beta-only-plugin', enabled: true },
                { pluginId: 'garage-band', enabled: false },
            ]);
            expect(await adapter.getAllPluginMeta()).toEqual([
                { pluginId: 'self-hosted-plugin', enabled: true },
            ]);

            // Installation A mutating/deleting plugin_meta cannot affect Installation B or default
            await adapter.setPluginEnabled('garage-band', false, INST_A);
            await adapter.deletePluginMeta('garage-band', INST_A);
            await adapter.deletePluginMeta('beta-only-plugin', INST_A);
            await adapter.deletePluginMeta('self-hosted-plugin', INST_A);

            expect(await adapter.isPluginEnabled('garage-band', INST_A)).toBeNull();
            expect(await adapter.isPluginEnabled('garage-band', INST_B)).toBe(false);
            expect(await adapter.isPluginEnabled('beta-only-plugin', INST_B)).toBe(true);
            expect(await adapter.isPluginEnabled('self-hosted-plugin')).toBe(true);
        });
    });

    describe('yt_dlp_cookies table isolation', () => {
        it('prevents Installation A from reading, listing, rotating, updating, or deleting Installation B cookies', async () => {
            await adapter.addCookie('alpha-cookie', 'alpha-secret-content', INST_A);
            await adapter.addCookie('beta-cookie', 'beta-secret-content', INST_B);
            await adapter.addCookie('default-cookie', 'default-secret-content');

            const cookiesA = await adapter.getCookies(INST_A);
            const cookiesB = await adapter.getCookies(INST_B);
            const cookiesDefault = await adapter.getCookies();

            expect(cookiesA).toHaveLength(1);
            expect(cookiesA[0].name).toBe('alpha-cookie');
            expect(cookiesA[0].content).toBe('alpha-secret-content');
            expect(cookiesA[0].installationId).toBe(INST_A);

            expect(cookiesB).toHaveLength(1);
            expect(cookiesB[0].name).toBe('beta-cookie');
            expect(cookiesB[0].content).toBe('beta-secret-content');
            expect(cookiesB[0].installationId).toBe(INST_B);

            expect(cookiesDefault).toHaveLength(1);
            expect(cookiesDefault[0].name).toBe('default-cookie');
            expect(cookiesDefault[0].installationId).toBe('default');

            const betaCookieId = cookiesB[0].id;

            // Installation A cannot fetch Installation B cookie even with exact numeric ID
            expect(await adapter.getCookie(betaCookieId, INST_A)).toBeNull();

            // Installation A getBestCookie only selects from Installation A
            const bestA = await adapter.getBestCookie(INST_A);
            expect(bestA?.name).toBe('alpha-cookie');

            // Installation A cannot update, rotate stats on, or delete Installation B's cookie
            await adapter.updateCookie(
                betaCookieId,
                { name: 'hijacked', isActive: false, content: 'overwritten' },
                INST_A,
            );
            await adapter.rotateCookieStats(betaCookieId, false, INST_A);
            await adapter.deleteCookie(betaCookieId, INST_A);

            const betaAfterAttacks = await adapter.getCookie(betaCookieId, INST_B);
            expect(betaAfterAttacks).not.toBeNull();
            expect(betaAfterAttacks!.name).toBe('beta-cookie');
            expect(betaAfterAttacks!.content).toBe('beta-secret-content');
            expect(betaAfterAttacks!.isActive).toBe(true);
            expect(betaAfterAttacks!.failureCount).toBe(0);
            expect(betaAfterAttacks!.successCount).toBe(0);
        });
    });
});
