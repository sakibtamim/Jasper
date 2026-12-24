import fs from 'fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'path';

import { ENCRYPTION_KEY } from '../../config/env.js';
import { decrypt, encrypt } from '../../utils/encryption.js';
import logger from '../logger.js';
import { runMigrations } from './migrations/index.js';
import {
    DatabaseAdapter,
    PlayRecord,
    Session,
    SongStats,
    User,
    UserStats,
    YtDlpCookie,
} from './types.js';

interface SqliteSearchCacheRow {
    query: string;
    songTitle: string;
    songUrl: string;
    duration: number;
    thumbnail: string | null;
    cachedAt: string;
    expiresAt: string;
}

interface SqliteAudioMetadataRow {
    videoId: string;
    title: string;
    url: string;
    duration: number;
    thumbnail: string | null;
    searchTerms: string;
    cachedAt: string;
    expiresAt: string;
}

interface SqliteCookieRow {
    id: number;
    name: string;
    content: string;
    is_active: number;
    success_count: number;
    failure_count: number;
    last_used: string | null;
    created_at: string;
    updated_at: string;
    installation_id?: string;
}

export class SqliteAdapter implements DatabaseAdapter {
    private db: DatabaseSync | null = null;
    private dbPath: string;

    constructor(customPath?: string) {
        this.dbPath =
            customPath ||
            process.env.SQLITE_PATH ||
            process.env.DATABASE_PATH ||
            path.join(process.cwd(), 'data', 'jasper.db');

        // Ensure directory exists
        const dir = path.dirname(this.dbPath);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
    }

    async init(options?: { profile?: 'self-hosted' | 'hosted'; release?: string }): Promise<void> {
        try {
            this.db = new DatabaseSync(this.dbPath);
            this.db.exec('PRAGMA busy_timeout = 5000');
            this.db.exec('PRAGMA journal_mode = WAL');

            await runMigrations({
                dialect: 'sqlite',
                sqliteDb: this.db,
                profile: options?.profile,
                release: options?.release,
            });

            logger.info(`[db] SQLite database initialized at ${this.dbPath}`);
        } catch (error) {
            logger.error(`[db] Failed to initialize SQLite: ${error}`);
            throw error;
        }
    }

    async trackPlay(record: PlayRecord): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');

        const installationId = record.installationId ?? `local:${record.guildId}`;

        const stmt = this.db.prepare(`
      INSERT INTO plays (user_id, guild_id, channel_id, bot_name, song_title, song_url, duration, thumbnail, installation_id, played_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

        stmt.run(
            record.userId,
            record.guildId,
            record.channelId,
            record.botName,
            record.songTitle,
            record.songUrl,
            record.duration,
            record.thumbnail || null,
            installationId,
            record.playedAt.toISOString(),
        );
    }

    async getTopSongs(limit: number = 10, installationId?: string): Promise<SongStats[]> {
        if (!this.db) throw new Error('Database not initialized');

        const sql = installationId
            ? `
      SELECT 
        song_title as songTitle,
        song_url as songUrl,
        COUNT(*) as playCount,
        SUM(duration) as totalDuration,
        MAX(played_at) as lastPlayedAt,
        MAX(thumbnail) as thumbnail
      FROM plays
      WHERE installation_id = ?
      GROUP BY song_url
      ORDER BY playCount DESC
      LIMIT ?
    `
            : `
      SELECT 
        song_title as songTitle,
        song_url as songUrl,
        COUNT(*) as playCount,
        SUM(duration) as totalDuration,
        MAX(played_at) as lastPlayedAt,
        MAX(thumbnail) as thumbnail
      FROM plays
      GROUP BY song_url
      ORDER BY playCount DESC
      LIMIT ?
    `;

        interface SongStatsRow {
            songTitle: string;
            songUrl: string;
            playCount: number;
            totalDuration: number;
            lastPlayedAt: string;
            thumbnail?: string;
        }

        const stmt = this.db.prepare(sql);
        const rows = (installationId
            ? stmt.all(installationId, limit)
            : stmt.all(limit)) as unknown as SongStatsRow[];
        return rows.map((row) => ({
            ...row,
            lastPlayedAt: new Date(row.lastPlayedAt),
        }));
    }

    async getTopUsers(limit: number = 10, installationId?: string): Promise<UserStats[]> {
        if (!this.db) throw new Error('Database not initialized');

        const sql = installationId
            ? `
      SELECT 
        user_id as userId,
        COUNT(*) as playCount,
        SUM(duration) as totalDuration,
        MAX(played_at) as lastPlayedAt
      FROM plays
      WHERE installation_id = ?
      GROUP BY user_id
      ORDER BY playCount DESC
      LIMIT ?
    `
            : `
      SELECT 
        user_id as userId,
        COUNT(*) as playCount,
        SUM(duration) as totalDuration,
        MAX(played_at) as lastPlayedAt
      FROM plays
      GROUP BY user_id
      ORDER BY playCount DESC
      LIMIT ?
    `;

        interface UserStatsRow {
            userId: string;
            playCount: number;
            totalDuration: number;
            lastPlayedAt: string;
        }

        const stmt = this.db.prepare(sql);
        const rows = (installationId
            ? stmt.all(installationId, limit)
            : stmt.all(limit)) as unknown as UserStatsRow[];
        return rows.map((row) => ({
            ...row,
            lastPlayedAt: new Date(row.lastPlayedAt),
        }));
    }

    async getGlobalStats(installationId?: string): Promise<{
        totalPlays: number;
        totalDuration: number;
    }> {
        if (!this.db) throw new Error('Database not initialized');

        const sql = installationId
            ? `
      SELECT 
        COUNT(*) as totalPlays,
        COALESCE(SUM(duration), 0) as totalDuration
      FROM plays
      WHERE installation_id = ?
    `
            : `
      SELECT 
        COUNT(*) as totalPlays,
        COALESCE(SUM(duration), 0) as totalDuration
      FROM plays
    `;

        const stmt = this.db.prepare(sql);
        return (installationId ? stmt.get(installationId) : stmt.get()) as {
            totalPlays: number;
            totalDuration: number;
        };
    }

    async getCachedSearchResult(
        query: string,
    ): Promise<import('./types.js').CachedSearchResult | null> {
        if (!this.db) throw new Error('Database not initialized');

        const stmt = this.db.prepare(`
      SELECT query, song_title as songTitle, song_url as songUrl, duration, thumbnail, cached_at as cachedAt, expires_at as expiresAt
      FROM search_cache
      WHERE query = ? AND expires_at > datetime('now')
    `);

        const row = stmt.get(query) as
            | {
                  query: string;
                  songTitle: string;
                  songUrl: string;
                  duration: number;
                  thumbnail?: string;
                  cachedAt: string;
                  expiresAt: string;
              }
            | undefined;
        if (!row) return null;

        return {
            query: row.query,
            songTitle: row.songTitle,
            songUrl: row.songUrl,
            duration: row.duration,
            thumbnail: row.thumbnail ?? undefined,
            cachedAt: new Date(row.cachedAt),
            expiresAt: new Date(row.expiresAt),
        };
    }

    async setCachedSearchResult(
        query: string,
        songTitle: string,
        songUrl: string,
        duration: number,
        thumbnail: string | undefined,
        ttlHours: number,
    ): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');

        const expiresAt = new Date(Date.now() + ttlHours * 60 * 60 * 1000).toISOString();

        const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO search_cache (query, song_title, song_url, duration, thumbnail, expires_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

        stmt.run(query, songTitle, songUrl, duration, thumbnail || null, expiresAt);
    }

    async getAudioMetadata(videoId: string): Promise<import('./types.js').AudioMetadata | null> {
        if (!this.db) throw new Error('Database not initialized');

        const stmt = this.db.prepare(`
      SELECT video_id as videoId, title, url, duration, thumbnail, search_terms as searchTerms, cached_at as cachedAt, expires_at as expiresAt
      FROM audio_metadata
      WHERE video_id = ? AND expires_at > datetime('now')
    `);

        const row = stmt.get(videoId) as
            | {
                  videoId: string;
                  title: string;
                  url: string;
                  duration: number;
                  thumbnail?: string;
                  searchTerms: string;
                  cachedAt: string;
                  expiresAt: string;
              }
            | undefined;
        if (!row) return null;

        return {
            videoId: row.videoId,
            title: row.title,
            url: row.url,
            duration: row.duration,
            thumbnail: row.thumbnail ?? undefined,
            searchTerms: JSON.parse(row.searchTerms),
            cachedAt: new Date(row.cachedAt),
            expiresAt: new Date(row.expiresAt),
        };
    }

    async setAudioMetadata(
        videoId: string,
        title: string,
        url: string,
        duration: number,
        thumbnail: string | undefined,
        searchTerms: string[],
        ttlHours: number,
    ): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');

        const expiresAt = new Date(Date.now() + ttlHours * 60 * 60 * 1000).toISOString();

        const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO audio_metadata (video_id, title, url, duration, thumbnail, search_terms, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

        stmt.run(
            videoId,
            title,
            url,
            duration,
            thumbnail || null,
            JSON.stringify(searchTerms),
            expiresAt,
        );
    }

    async getRandomCachedSong(): Promise<import('./types.js').AudioMetadata | null> {
        if (!this.db) throw new Error('Database not initialized');

        const stmt = this.db.prepare(`
      SELECT video_id as videoId, title, url, duration, thumbnail, search_terms as searchTerms, cached_at as cachedAt, expires_at as expiresAt
      FROM audio_metadata
      WHERE expires_at > datetime('now')
      ORDER BY RANDOM()
      LIMIT 1
    `);

        const row = stmt.get() as
            | {
                  videoId: string;
                  title: string;
                  url: string;
                  duration: number;
                  thumbnail?: string;
                  searchTerms: string;
                  cachedAt: string;
                  expiresAt: string;
              }
            | undefined;
        if (!row) return null;

        return {
            videoId: row.videoId,
            title: row.title,
            url: row.url,
            duration: row.duration,
            thumbnail: row.thumbnail ?? undefined,
            searchTerms: JSON.parse(row.searchTerms),
            cachedAt: new Date(row.cachedAt),
            expiresAt: new Date(row.expiresAt),
        };
    }

    async cleanupExpiredCache(): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');

        const searchStmt = this.db.prepare(
            `DELETE FROM search_cache WHERE expires_at <= datetime('now')`,
        );
        const audioStmt = this.db.prepare(
            `DELETE FROM audio_metadata WHERE expires_at <= datetime('now')`,
        );

        const searchDeleted = searchStmt.run().changes;
        const audioDeleted = audioStmt.run().changes;

        if (searchDeleted > 0 || audioDeleted > 0) {
            logger.info(
                `[db] Cleaned up ${searchDeleted} expired search cache entries and ${audioDeleted} expired audio metadata entries`,
            );
        }
    }

    async getCacheStats(): Promise<{
        searchCacheSize: number;
        audioMetadataCount: number;
    }> {
        if (!this.db) throw new Error('Database not initialized');

        const searchStmt = this.db.prepare(
            `SELECT COUNT(*) as count FROM search_cache WHERE expires_at > datetime('now')`,
        );
        const audioStmt = this.db.prepare(
            `SELECT COUNT(*) as count FROM audio_metadata WHERE expires_at > datetime('now')`,
        );

        const searchCount = (searchStmt.get() as { count: number }).count;
        const audioCount = (audioStmt.get() as { count: number }).count;

        return {
            searchCacheSize: searchCount,
            audioMetadataCount: audioCount,
        };
    }

    async getTopChannels(
        limit: number = 10,
        installationId?: string,
    ): Promise<import('./types.js').ChannelStats[]> {
        if (!this.db) throw new Error('Database not initialized');

        const sql = installationId
            ? `
      SELECT 
        guild_id as guildId,
        '' as guildName,
        channel_id as channelId,
        '' as channelName,
        COUNT(*) as playCount
      FROM plays
      WHERE installation_id = ?
      GROUP BY channel_id, guild_id
      ORDER BY playCount DESC
      LIMIT ?
    `
            : `
      SELECT 
        guild_id as guildId,
        '' as guildName,
        channel_id as channelId,
        '' as channelName,
        COUNT(*) as playCount
      FROM plays
      GROUP BY channel_id, guild_id
      ORDER BY playCount DESC
      LIMIT ?
    `;

        const stmt = this.db.prepare(sql);
        return (installationId
            ? stmt.all(installationId, limit)
            : stmt.all(limit)) as unknown as import('./types.js').ChannelStats[];
    }

    async getTopBots(
        limit: number = 10,
        installationId?: string,
    ): Promise<import('./types.js').BotStats[]> {
        if (!this.db) throw new Error('Database not initialized');

        const sql = installationId
            ? `
      SELECT 
        bot_name as botName,
        COUNT(*) as playCount
      FROM plays
      WHERE installation_id = ?
      GROUP BY bot_name
      ORDER BY playCount DESC
      LIMIT ?
    `
            : `
      SELECT 
        bot_name as botName,
        COUNT(*) as playCount
      FROM plays
      GROUP BY bot_name
      ORDER BY playCount DESC
      LIMIT ?
    `;

        const stmt = this.db.prepare(sql);
        return (installationId
            ? stmt.all(installationId, limit)
            : stmt.all(limit)) as unknown as import('./types.js').BotStats[];
    }

    async trackCacheHit(
        entityId: string,
        entityName: string,
        entityType: 'user' | 'bot',
    ): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');

        const stmt = this.db.prepare(`
      INSERT INTO cache_hits (entity_id, entity_name, entity_type)
      VALUES (?, ?, ?)
    `);

        stmt.run(entityId, entityName, entityType);
    }

    async getTopCacheHits(limit: number = 10): Promise<import('./types.js').CacheHitStats[]> {
        if (!this.db) throw new Error('Database not initialized');

        const stmt = this.db.prepare(`
      SELECT 
        entity_id as entityId,
        entity_name as entityName,
        entity_type as entityType,
        COUNT(*) as cacheHits
      FROM cache_hits
      GROUP BY entity_id, entity_name, entity_type
      ORDER BY cacheHits DESC
      LIMIT ?
    `);

        return stmt.all(limit) as unknown as import('./types.js').CacheHitStats[];
    }

    async getAllCachedVideoIds(): Promise<string[]> {
        if (!this.db) throw new Error('Database not initialized');

        const stmt = this.db.prepare(`SELECT video_id as videoId FROM audio_metadata`);

        const rows = stmt.all() as { videoId: string }[];
        return rows.map((row) => row.videoId);
    }

    async close(): Promise<void> {
        if (this.db) {
            this.db.close();
            this.db = null;
        }
    }

    async upsertUser(user: User): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');
        const stmt = this.db.prepare(`
      INSERT INTO users (id, username, discriminator, avatar, access_token, refresh_token, expires_at, updated_at)
      VALUES (@id, @username, @discriminator, @avatar, @accessToken, @refreshToken, @expiresAt, datetime('now'))
      ON CONFLICT(id) DO UPDATE SET
        username = excluded.username,
        discriminator = excluded.discriminator,
        avatar = excluded.avatar,
        access_token = excluded.access_token,
        refresh_token = excluded.refresh_token,
        expires_at = excluded.expires_at,
        updated_at = datetime('now')
    `);
        stmt.run({
            '@id': user.id,
            '@username': user.username,
            '@discriminator': user.discriminator,
            '@avatar': user.avatar || null,
            '@accessToken': user.accessToken,
            '@refreshToken': user.refreshToken,
            '@expiresAt': user.expiresAt.toISOString(),
        });
    }

    async createSession(session: Session): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');
        const stmt = this.db.prepare(`
      INSERT INTO sessions (id, user_id, expires_at, created_at)
      VALUES (@id, @userId, @expiresAt, @createdAt)
    `);
        stmt.run({
            '@id': session.id,
            '@userId': session.userId,
            '@expiresAt': session.expiresAt.toISOString(),
            '@createdAt': session.createdAt.toISOString(),
        });
    }

    async getSession(sessionId: string): Promise<Session | null> {
        if (!this.db) throw new Error('Database not initialized');
        const stmt = this.db.prepare(`
      SELECT 
        id, 
        user_id as userId, 
        expires_at as expiresAt, 
        created_at as createdAt
      FROM sessions
      WHERE id = ? AND expires_at > datetime('now')
    `);

        interface SessionRow {
            id: string;
            userId: string;
            expiresAt: string;
            createdAt: string;
        }

        const row = stmt.get(sessionId) as SessionRow | undefined;
        if (!row) return null;
        return {
            id: row.id,
            userId: row.userId,
            expiresAt: new Date(row.expiresAt),
            createdAt: new Date(row.createdAt),
        };
    }

    async deleteSession(sessionId: string): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');
        const stmt = this.db.prepare('DELETE FROM sessions WHERE id = ?');
        stmt.run(sessionId);
    }

    async getUser(userId: string): Promise<User | null> {
        if (!this.db) throw new Error('Database not initialized');
        const stmt = this.db.prepare(`
      SELECT 
        id, username, discriminator, avatar, 
        access_token as accessToken, 
        refresh_token as refreshToken, 
        expires_at as expiresAt, 
        created_at as createdAt, 
        updated_at as updatedAt
      FROM users
      WHERE id = ?
    `);

        interface UserRow {
            id: string;
            username: string;
            discriminator: string;
            avatar: string | null;
            accessToken: string;
            refreshToken: string;
            expiresAt: string;
            createdAt: string;
            updatedAt: string;
        }

        const row = stmt.get(userId) as UserRow | undefined;
        if (!row) return null;

        return {
            id: row.id,
            username: row.username,
            discriminator: row.discriminator,
            avatar: row.avatar || undefined,
            accessToken: decrypt(row.accessToken, ENCRYPTION_KEY),
            refreshToken: decrypt(row.refreshToken, ENCRYPTION_KEY),
            expiresAt: new Date(row.expiresAt),
            createdAt: new Date(row.createdAt),
            updatedAt: new Date(row.updatedAt),
        };
    }

    // DevTools methods
    async getAllUsers(
        limit: number = 50,
        offset: number = 0,
    ): Promise<{ users: User[]; total: number }> {
        if (!this.db) throw new Error('Database not initialized');

        const countStmt = this.db.prepare('SELECT COUNT(*) as count FROM users');
        const total = (countStmt.get() as { count: number }).count;

        const stmt = this.db.prepare(`
      SELECT 
        id, username, discriminator, avatar, 
        access_token as accessToken, 
        refresh_token as refreshToken, 
        expires_at as expiresAt, 
        created_at as createdAt, 
        updated_at as updatedAt
      FROM users
      ORDER BY created_at DESC
      LIMIT ? OFFSET ?
    `);

        interface UserRow {
            id: string;
            username: string;
            discriminator: string;
            avatar: string | null;
            accessToken: string;
            refreshToken: string;
            expiresAt: string;
            createdAt: string;
            updatedAt: string;
        }

        const rows = stmt.all(limit, offset) as unknown as UserRow[];

        const users = rows.map((row) => {
            let accessToken = row.accessToken;
            let refreshToken = row.refreshToken;
            try {
                accessToken = ENCRYPTION_KEY
                    ? decrypt(row.accessToken, ENCRYPTION_KEY)
                    : '[No Key]';
            } catch (e) {
                logger.warn(
                    `[db-devtools] Failed to decrypt access token for user ${row.id}: ${e instanceof Error ? e.message : String(e)}`,
                );
                accessToken = '[Decryption Failed]';
            }
            try {
                refreshToken = ENCRYPTION_KEY
                    ? decrypt(row.refreshToken, ENCRYPTION_KEY)
                    : '[No Key]';
            } catch (e) {
                logger.warn(
                    `[db-devtools] Failed to decrypt refresh token for user ${row.id}: ${e instanceof Error ? e.message : String(e)}`,
                );
                refreshToken = '[Decryption Failed]';
            }

            return {
                id: row.id,
                username: row.username,
                discriminator: row.discriminator,
                avatar: row.avatar || undefined,
                accessToken,
                refreshToken,
                expiresAt: new Date(row.expiresAt),
                createdAt: new Date(row.createdAt),
                updatedAt: new Date(row.updatedAt),
            };
        });

        return { users, total };
    }

    async deleteUser(userId: string): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');
        const stmt = this.db.prepare('DELETE FROM users WHERE id = ?');
        stmt.run(userId);
    }

    async getAllSessions(
        limit: number = 50,
        offset: number = 0,
    ): Promise<{ sessions: Session[]; total: number }> {
        if (!this.db) throw new Error('Database not initialized');

        const countStmt = this.db.prepare('SELECT COUNT(*) as count FROM sessions');
        const total = (countStmt.get() as { count: number }).count;

        const stmt = this.db.prepare(`
      SELECT id, user_id as userId, expires_at as expiresAt, created_at as createdAt
      FROM sessions
      ORDER BY created_at DESC
      LIMIT ? OFFSET ?
    `);

        interface SessionRow {
            id: string;
            userId: string;
            expiresAt: string;
            createdAt: string;
        }

        const rows = stmt.all(limit, offset) as unknown as SessionRow[];
        const sessions = rows.map((row) => ({
            id: row.id,
            userId: row.userId,
            expiresAt: new Date(row.expiresAt),
            createdAt: new Date(row.createdAt),
        }));

        return { sessions, total };
    }

    async getAllCacheEntries(
        limit: number = 50,
        offset: number = 0,
    ): Promise<{
        entries: import('./types.js').CachedSearchResult[];
        total: number;
    }> {
        if (!this.db) throw new Error('Database not initialized');

        const countStmt = this.db.prepare('SELECT COUNT(*) as count FROM search_cache');
        const total = (countStmt.get() as { count: number }).count;

        const stmt = this.db.prepare(`
      SELECT query, song_title as songTitle, song_url as songUrl, duration, thumbnail, cached_at as cachedAt, expires_at as expiresAt
      FROM search_cache
      ORDER BY cached_at DESC
      LIMIT ? OFFSET ?
    `);

        const rows = stmt.all(limit, offset) as unknown as SqliteSearchCacheRow[];
        const entries = rows.map((row) => ({
            query: row.query,
            songTitle: row.songTitle,
            songUrl: row.songUrl,
            duration: row.duration,
            thumbnail: row.thumbnail ?? undefined,
            cachedAt: new Date(row.cachedAt),
            expiresAt: new Date(row.expiresAt),
        }));

        return { entries, total };
    }

    async deleteCacheEntry(query: string): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');
        const stmt = this.db.prepare('DELETE FROM search_cache WHERE query = ?');
        stmt.run(query);
    }

    async getAllAudioCacheEntries(
        limit: number = 50,
        offset: number = 0,
    ): Promise<{ entries: import('./types.js').AudioMetadata[]; total: number }> {
        if (!this.db) throw new Error('Database not initialized');

        const countStmt = this.db.prepare('SELECT COUNT(*) as count FROM audio_metadata');
        const total = (countStmt.get() as { count: number }).count;

        const stmt = this.db.prepare(`
      SELECT video_id as videoId, title, url, duration, thumbnail, search_terms as searchTerms, cached_at as cachedAt, expires_at as expiresAt
      FROM audio_metadata
      ORDER BY cached_at DESC
      LIMIT ? OFFSET ?
    `);

        const rows = stmt.all(limit, offset) as unknown as SqliteAudioMetadataRow[];
        const entries = rows.map((row) => ({
            videoId: row.videoId,
            title: row.title,
            url: row.url,
            duration: row.duration,
            thumbnail: row.thumbnail ?? undefined,
            searchTerms: JSON.parse(row.searchTerms),
            cachedAt: new Date(row.cachedAt),
            expiresAt: new Date(row.expiresAt),
        }));

        return { entries, total };
    }

    async deleteAudioCacheEntry(videoId: string): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');
        const stmt = this.db.prepare('DELETE FROM audio_metadata WHERE video_id = ?');
        stmt.run(videoId);
    }

    async updateAudioThumbnail(videoId: string, thumbnail: string): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');
        const stmt = this.db.prepare('UPDATE audio_metadata SET thumbnail = ? WHERE video_id = ?');
        stmt.run(thumbnail, videoId);
    }

    async deletePlaysForSong(songUrl: string, installationId?: string): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');
        if (installationId) {
            const stmt = this.db.prepare(
                'DELETE FROM plays WHERE song_url = ? AND installation_id = ?',
            );
            stmt.run(songUrl, installationId);
            return;
        }
        const stmt = this.db.prepare('DELETE FROM plays WHERE song_url = ?');
        stmt.run(songUrl);
    }

    async deletePlaysForUser(userId: string, installationId?: string): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');
        if (installationId) {
            const stmt = this.db.prepare(
                'DELETE FROM plays WHERE user_id = ? AND installation_id = ?',
            );
            stmt.run(userId, installationId);
            return;
        }
        const stmt = this.db.prepare('DELETE FROM plays WHERE user_id = ?');
        stmt.run(userId);
    }

    async deletePlaysForChannel(channelId: string, installationId?: string): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');
        if (installationId) {
            const stmt = this.db.prepare(
                'DELETE FROM plays WHERE channel_id = ? AND installation_id = ?',
            );
            stmt.run(channelId, installationId);
            return;
        }
        const stmt = this.db.prepare('DELETE FROM plays WHERE channel_id = ?');
        stmt.run(channelId);
    }

    async deletePlaysForBot(botName: string, installationId?: string): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');
        if (installationId) {
            const stmt = this.db.prepare(
                'DELETE FROM plays WHERE bot_name = ? AND installation_id = ?',
            );
            stmt.run(botName, installationId);
            return;
        }
        const stmt = this.db.prepare('DELETE FROM plays WHERE bot_name = ?');
        stmt.run(botName);
    }

    // Plugin Repository Implementation
    async getPluginData(
        pluginName: string,
        key: string,
        installationId: string = 'default',
    ): Promise<unknown | null> {
        if (!this.db) throw new Error('Database not initialized');
        const stmt = this.db.prepare(
            'SELECT value FROM plugin_storage WHERE plugin_name = ? AND key = ? AND installation_id = ?',
        );
        const row = stmt.get(pluginName, key, installationId) as { value: string } | undefined;
        if (!row) return null;
        try {
            return JSON.parse(row.value);
        } catch {
            return row.value;
        }
    }

    async setPluginData(
        pluginName: string,
        key: string,
        value: unknown,
        installationId: string = 'default',
    ): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');
        const stmt = this.db.prepare(`
      INSERT INTO plugin_storage (plugin_name, key, value, installation_id, updated_at)
      VALUES (?, ?, ?, ?, datetime('now'))
      ON CONFLICT(plugin_name, key, installation_id) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at
    `);
        stmt.run(pluginName, key, JSON.stringify(value), installationId);
    }

    async deletePluginData(
        pluginName: string,
        key: string,
        installationId: string = 'default',
    ): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');
        const stmt = this.db.prepare(
            'DELETE FROM plugin_storage WHERE plugin_name = ? AND key = ? AND installation_id = ?',
        );
        stmt.run(pluginName, key, installationId);
    }

    async clearPluginData(pluginName: string, installationId?: string): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');
        if (installationId) {
            const stmt = this.db.prepare(
                'DELETE FROM plugin_storage WHERE plugin_name = ? AND installation_id = ?',
            );
            stmt.run(pluginName, installationId);
        } else {
            const stmt = this.db.prepare('DELETE FROM plugin_storage WHERE plugin_name = ?');
            stmt.run(pluginName);
        }
    }

    // Plugin Meta Implementation
    async isPluginEnabled(
        pluginId: string,
        installationId: string = 'default',
    ): Promise<boolean | null> {
        if (!this.db) throw new Error('Database not initialized');
        const stmt = this.db.prepare(
            'SELECT enabled FROM plugin_meta WHERE plugin_id = ? AND installation_id = ?',
        );
        const row = stmt.get(pluginId, installationId) as { enabled: number } | undefined;
        if (!row) return null;
        return row.enabled === 1;
    }

    async setPluginEnabled(
        pluginId: string,
        enabled: boolean,
        installationId: string = 'default',
    ): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');
        const stmt = this.db.prepare(`
      INSERT INTO plugin_meta (plugin_id, enabled, installation_id, updated_at)
      VALUES (?, ?, ?, datetime('now'))
      ON CONFLICT(plugin_id, installation_id) DO UPDATE SET
        enabled = excluded.enabled,
        updated_at = excluded.updated_at
    `);
        stmt.run(pluginId, enabled ? 1 : 0, installationId);
    }

    async deletePluginMeta(pluginId: string, installationId: string = 'default'): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');
        const stmt = this.db.prepare(
            'DELETE FROM plugin_meta WHERE plugin_id = ? AND installation_id = ?',
        );
        stmt.run(pluginId, installationId);
    }

    async getAllPluginMeta(
        installationId: string = 'default',
    ): Promise<Array<{ pluginId: string; enabled: boolean }>> {
        if (!this.db) throw new Error('Database not initialized');
        const stmt = this.db.prepare(
            'SELECT plugin_id, enabled FROM plugin_meta WHERE installation_id = ?',
        );
        const rows = stmt.all(installationId) as unknown as {
            plugin_id: string;
            enabled: number;
        }[];
        return rows.map((row) => ({
            pluginId: row.plugin_id,
            enabled: row.enabled === 1,
        }));
    }

    // Cookie Repository Implementation
    async addCookie(
        name: string,
        content: string,
        installationId: string = 'default',
    ): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');
        const encryptedContent = encrypt(content, ENCRYPTION_KEY);
        const stmt = this.db.prepare(`
      INSERT INTO yt_dlp_cookies (name, content, installation_id, updated_at)
      VALUES (?, ?, ?, datetime('now'))
    `);
        stmt.run(name, encryptedContent, installationId);
    }

    async getCookies(installationId: string = 'default'): Promise<YtDlpCookie[]> {
        if (!this.db) throw new Error('Database not initialized');
        const stmt = this.db.prepare(
            'SELECT * FROM yt_dlp_cookies WHERE installation_id = ? ORDER BY created_at DESC',
        );
        const rows = stmt.all(installationId) as unknown as SqliteCookieRow[];
        return rows.map((row) => ({
            id: row.id,
            name: row.name,
            content: decrypt(row.content, ENCRYPTION_KEY),
            isActive: row.is_active === 1,
            successCount: row.success_count,
            failureCount: row.failure_count,
            lastUsed: row.last_used ? new Date(row.last_used) : undefined,
            createdAt: new Date(row.created_at),
            updatedAt: new Date(row.updated_at),
            installationId: row.installation_id ?? 'default',
        }));
    }

    async getCookie(id: number, installationId: string = 'default'): Promise<YtDlpCookie | null> {
        if (!this.db) throw new Error('Database not initialized');
        const stmt = this.db.prepare(
            'SELECT * FROM yt_dlp_cookies WHERE id = ? AND installation_id = ?',
        );
        const row = stmt.get(id, installationId) as unknown as SqliteCookieRow | undefined;
        if (!row) return null;
        return {
            id: row.id,
            name: row.name,
            content: decrypt(row.content, ENCRYPTION_KEY),
            isActive: row.is_active === 1,
            successCount: row.success_count,
            failureCount: row.failure_count,
            lastUsed: row.last_used ? new Date(row.last_used) : undefined,
            createdAt: new Date(row.created_at),
            updatedAt: new Date(row.updated_at),
            installationId: row.installation_id ?? 'default',
        };
    }

    async updateCookie(
        id: number,
        updates: Partial<Omit<YtDlpCookie, 'id' | 'createdAt' | 'updatedAt' | 'installationId'>>,
        installationId: string = 'default',
    ): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');

        const sets: string[] = [];
        const values: import('node:sqlite').SQLInputValue[] = [];

        if (updates.name !== undefined) {
            sets.push('name = ?');
            values.push(updates.name);
        }
        if (updates.content !== undefined) {
            sets.push('content = ?');
            values.push(encrypt(updates.content, ENCRYPTION_KEY));
        }
        if (updates.isActive !== undefined) {
            sets.push('is_active = ?');
            values.push(updates.isActive ? 1 : 0);
        }
        if (updates.successCount !== undefined) {
            sets.push('success_count = ?');
            values.push(updates.successCount);
        }
        if (updates.failureCount !== undefined) {
            sets.push('failure_count = ?');
            values.push(updates.failureCount);
        }
        if (updates.lastUsed !== undefined) {
            sets.push('last_used = ?');
            values.push(updates.lastUsed.toISOString());
        }

        if (sets.length === 0) return;

        sets.push("updated_at = datetime('now')");
        values.push(id, installationId);

        const stmt = this.db.prepare(
            `UPDATE yt_dlp_cookies SET ${sets.join(', ')} WHERE id = ? AND installation_id = ?`,
        );
        stmt.run(...values);
    }

    async deleteCookie(id: number, installationId: string = 'default'): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');
        const stmt = this.db.prepare(
            'DELETE FROM yt_dlp_cookies WHERE id = ? AND installation_id = ?',
        );
        stmt.run(id, installationId);
    }

    async rotateCookieStats(
        id: number,
        success: boolean,
        installationId: string = 'default',
    ): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');
        const stmt = this.db.prepare(`
      UPDATE yt_dlp_cookies 
      SET 
        success_count = success_count + ?,
        failure_count = failure_count + ?,
        last_used = datetime('now'),
        updated_at = datetime('now')
      WHERE id = ? AND installation_id = ?
    `);
        stmt.run(success ? 1 : 0, success ? 0 : 1, id, installationId);
    }

    async getBestCookie(installationId: string = 'default'): Promise<YtDlpCookie | null> {
        if (!this.db) throw new Error('Database not initialized');
        // Prioritize active cookies with high success rate and low failure count
        // Randomize slightly to avoid thundering herd on one cookie
        const stmt = this.db.prepare(`
      SELECT * FROM yt_dlp_cookies 
      WHERE is_active = 1 AND installation_id = ?
      ORDER BY (CAST(success_count AS FLOAT) / (success_count + failure_count + 1)) DESC, last_used ASC
      LIMIT 1
    `);
        const row = stmt.get(installationId) as unknown as SqliteCookieRow | undefined;
        if (!row) return null;
        return {
            id: row.id,
            name: row.name,
            content: decrypt(row.content, ENCRYPTION_KEY),
            isActive: row.is_active === 1,
            successCount: row.success_count,
            failureCount: row.failure_count,
            lastUsed: row.last_used ? new Date(row.last_used) : undefined,
            createdAt: new Date(row.created_at),
            updatedAt: new Date(row.updated_at),
            installationId: row.installation_id ?? 'default',
        };
    }
}
