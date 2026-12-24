import os from 'node:os';
import path from 'node:path';

import { DB_TYPE, SQLITE_PATH, validatePostgresConfig } from '../../config/env.js';
import logger from '../logger.js';
import { PostgresAdapter } from './postgres-adapter.js';
import { SqliteAdapter } from './sqlite-adapter.js';
import { DatabaseAdapter } from './types.js';

let db: DatabaseAdapter;

if (DB_TYPE === 'postgres') {
    validatePostgresConfig();
    db = new PostgresAdapter();
} else {
    // Isolate SQLite per Vitest worker when no explicit path is configured
    // so parallel test suites never contend on the shared data/jasper.db file.
    const hasExplicitPath = Boolean(process.env.SQLITE_PATH || process.env.DATABASE_PATH);
    const isVitest = process.env.VITEST === 'true' || Boolean(process.env.VITEST_WORKER_ID);
    const effectiveSqlitePath =
        !hasExplicitPath && isVitest
            ? path.join(
                  os.tmpdir(),
                  `jasper-vitest-${process.pid}-${process.env.VITEST_WORKER_ID ?? '0'}.db`,
              )
            : SQLITE_PATH;
    db = new SqliteAdapter(effectiveSqlitePath);
}

// Initialize DB unless explicitly skipped (e.g. during release-time command publishing)
if (process.env.SKIP_DB_INIT !== 'true') {
    try {
        await db.init();
    } catch (err) {
        logger.error(`[db] Failed to initialize database: ${err}`);
        throw err;
    }
}

export function getDatabase(): DatabaseAdapter {
    return db;
}

export default db;
export * from './types.js';
export * from './migrations/index.js';
