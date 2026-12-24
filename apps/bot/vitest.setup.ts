import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';

if (process.env.DB_TYPE !== 'postgres' && !process.env.SQLITE_PATH && !process.env.DATABASE_PATH) {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jasper-vitest-db-'));
    process.env.SQLITE_PATH = path.join(tempDir, 'jasper.db');

    afterAll(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });
}
