import { CoreDataAccessor } from '@jasper/types';

import db from '../db/index.js';
import { SongStats, UserStats } from '../db/types.js';

export class ReadOnlyCoreDataAccessor implements CoreDataAccessor {
    async getTopSongs(limit?: number): Promise<SongStats[]> {
        return await db.getTopSongs(limit);
    }

    async getTopUsers(limit?: number): Promise<UserStats[]> {
        return await db.getTopUsers(limit);
    }

    async getGlobalStats(): Promise<{
        totalPlays: number;
        totalDuration: number;
    }> {
        return await db.getGlobalStats();
    }

    async isPluginEnabled(pluginId: string, installationId?: string): Promise<boolean | null> {
        return await db.isPluginEnabled(pluginId, installationId);
    }

    async setPluginEnabled(
        pluginId: string,
        enabled: boolean,
        installationId?: string,
    ): Promise<void> {
        return await db.setPluginEnabled(pluginId, enabled, installationId);
    }

    async getAllPluginMeta(
        installationId?: string,
    ): Promise<Array<{ pluginId: string; enabled: boolean }>> {
        return await db.getAllPluginMeta(installationId);
    }
}

// Singleton instance
const coreDataAccessor = new ReadOnlyCoreDataAccessor();
export default coreDataAccessor;
