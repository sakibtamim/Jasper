import fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';

import hostedGuardPlugin, {
    assertHostedRouteSafety,
    extractRouteUrlsFromPrintRoutes,
    isForbiddenHostedRoute,
} from '../hosted-guard.js';
import { buildServer, startServer } from '../server.js';

vi.mock('../../core/db/index.js', () => ({
    default: {
        getTopSongs: vi.fn().mockResolvedValue([]),
        getTopUsers: vi.fn().mockResolvedValue([]),
        getTopChannels: vi.fn().mockResolvedValue([]),
        getTopCacheHits: vi.fn().mockResolvedValue([]),
        getGlobalStats: vi.fn().mockResolvedValue({ totalPlays: 0, totalDuration: 0 }),
        getAllUsers: vi.fn().mockResolvedValue([]),
        getAllCookies: vi.fn().mockResolvedValue([]),
        getSession: vi.fn().mockResolvedValue(null),
        getUser: vi.fn().mockResolvedValue(null),
    },
}));

vi.mock('../../core/worker-pool.js', () => ({
    default: {
        getWorkers: vi.fn().mockReturnValue([]),
        getController: vi.fn().mockReturnValue(undefined),
    },
}));

vi.mock('../../core/music-player.js', () => ({
    default: {
        getQueues: vi.fn().mockReturnValue(new Map()),
        getQueue: vi.fn().mockReturnValue(undefined),
    },
}));

const TEST_WORKLOAD_TOKEN = 'workload-test-secret-token';
const TEST_OPERATOR_TOKEN = 'operator-test-secret-token';

describe('Hosted Route Safety Guard & Single-Cell Operator/Workload Routes', () => {
    it('boots cleanly in hosted profile with /api/workload/status registered', async () => {
        const app = buildServer({
            profile: 'hosted',
            workloadTokens: [TEST_WORKLOAD_TOKEN],
            operatorTokens: [TEST_OPERATOR_TOKEN],
        });

        await app.ready();

        // Must NOT false-positive on GET /api/workload/status
        expect(() => assertHostedRouteSafety(app, 'hosted')).not.toThrow();

        const statusRes = await app.inject({
            method: 'GET',
            url: '/api/workload/status',
            headers: {
                'x-jasper-workload-token': TEST_WORKLOAD_TOKEN,
            },
        });
        expect(statusRes.statusCode).toBe(200);
        const body = statusRes.json() as { status: string; mode: string };
        expect(body.status).toBe('active');
        expect(body.mode).toBe('single-cell');

        await app.close();
    });

    it('returns honest 501 Not Implemented for deferred POST /api/operator/drain', async () => {
        const app = buildServer({
            profile: 'hosted',
            operatorTokens: [TEST_OPERATOR_TOKEN],
        });

        const res = await app.inject({
            method: 'POST',
            url: '/api/operator/drain',
            headers: {
                'x-jasper-operator-token': TEST_OPERATOR_TOKEN,
            },
        });

        expect(res.statusCode).toBe(501);
        const body = res.json() as { error: string; message: string };
        expect(body.error).toBe('Not Implemented');
        expect(body.message).toContain('deferred');

        await app.close();
    });

    it('extracts exact route paths without substring collisions (flat and nested trees)', () => {
        const flatSample = [
            '├── /api/workload/status (GET, HEAD)',
            '├── /api/operator/health (GET, HEAD)',
            '└── /api/status (GET, HEAD)',
        ].join('\n');

        expect(extractRouteUrlsFromPrintRoutes(flatSample)).toEqual([
            '/api/workload/status',
            '/api/operator/health',
            '/api/status',
        ]);

        const nestedSample = [
            '└── / (GET, HEAD)',
            '    ├── api/workload/status (GET, HEAD)',
            '    ├── api/status (GET, HEAD)',
            '    └── api/plugins/:pluginId/storage (GET, HEAD)',
            '        └── /:filename (GET, HEAD)',
        ].join('\n');

        expect(extractRouteUrlsFromPrintRoutes(nestedSample)).toEqual([
            '/',
            '/api/workload/status',
            '/api/status',
            '/api/plugins/:pluginId/storage',
            '/api/plugins/:pluginId/storage/:filename',
        ]);
        expect(isForbiddenHostedRoute('/api/workload/status').forbidden).toBe(false);
        expect(isForbiddenHostedRoute('/api/status').forbidden).toBe(true);
    });

    it.each([
        ['/api/status', 'global dashboard status'],
        ['/api/queues', 'global dashboard queues'],
        ['/api/cache', 'global dashboard cache'],
        ['/api/logs', 'global dashboard logs'],
        ['/api/stats', 'global dashboard stats'],
        ['/api/auth/login', 'legacy /api/auth/*'],
        ['/api/devtools/stats', 'DevTools /api/devtools/*'],
        ['/api/plugins/install', 'customer plugin install'],
        ['/api/plugins/:pluginId/storage', 'customer plugin storage'],
        ['/api/plugins/:pluginId/storage/:filename', 'customer plugin storage'],
        ['/api/plugins/:pluginId/toggle', 'customer plugin toggle'],
    ])(
        'assertHostedRouteSafety blocks forbidden route %s (%s)',
        async (routePath, expectedRule) => {
            const app = fastify();
            await app.register(hostedGuardPlugin, { profile: 'self-hosted' });
            app.get(routePath, async () => ({ ok: true }));
            await app.ready();

            expect(() => assertHostedRouteSafety(app, 'hosted')).toThrow(
                new RegExp(
                    `Hosted startup validation failed:.*${expectedRule.replace(/[/*]/g, '\\$&')}`,
                ),
            );

            await app.close();
        },
    );

    it('hostedGuardPlugin fails closed during onRoute for /storage and /toggle while allowing /api/workload/status', async () => {
        const safeApp = fastify();
        await safeApp.register(hostedGuardPlugin, { profile: 'hosted' });
        safeApp.get('/api/workload/status', async () => ({ status: 'active' }));
        await expect(safeApp.ready()).resolves.toBeDefined();
        await safeApp.close();

        const storageApp = fastify();
        await storageApp.register(hostedGuardPlugin, { profile: 'hosted' });
        expect(() => {
            storageApp.get('/api/plugins/:pluginId/storage/:filename', async () => ({}));
        }).toThrow(/customer plugin storage/);

        const toggleApp = fastify();
        await toggleApp.register(hostedGuardPlugin, { profile: 'hosted' });
        expect(() => {
            toggleApp.post('/api/plugins/:pluginId/toggle', async () => ({}));
        }).toThrow(/customer plugin toggle/);
    });

    it('startServer awaits server.ready() before assertHostedRouteSafety so async forbidden plugins fail closed', async () => {
        // Build an unready self-hosted server with an async plugin registering /api/auth/login
        // (no synchronous legacy dashboard routes, and no OAuth env dependency) so inspecting
        // before ready() would miss the forbidden route.
        const unreadyAuthApp = buildServer({
            profile: 'self-hosted',
            enableLegacyAuth: false,
            enableLegacyDashboard: false,
            enableDevtools: false,
            enablePluginManagement: false,
        });
        unreadyAuthApp.register(async (instance) => {
            instance.get('/api/auth/login', async () => ({ ok: true }));
        });
        const authListenSpy = vi
            .spyOn(unreadyAuthApp, 'listen')
            .mockResolvedValue('http://0.0.0.0:0');

        try {
            // Prove that before ready(), async plugin routes are not yet materialized
            expect(() => assertHostedRouteSafety(unreadyAuthApp, 'hosted')).not.toThrow();

            // startServer must call ready() first and catch the forbidden async /api/auth/* route
            await expect(
                startServer({ profile: 'hosted', serverInstance: unreadyAuthApp }),
            ).rejects.toThrow(/Hosted startup validation failed:.*legacy \/api\/auth\/\*/);
            expect(authListenSpy).not.toHaveBeenCalled();
        } finally {
            await unreadyAuthApp.close();
        }

        const unreadyPluginMgmtApp = buildServer({
            profile: 'self-hosted',
            enableLegacyAuth: false,
            enableLegacyDashboard: false,
            enableDevtools: false,
            enablePluginManagement: true,
        });
        const pluginMgmtListenSpy = vi
            .spyOn(unreadyPluginMgmtApp, 'listen')
            .mockResolvedValue('http://0.0.0.0:0');

        try {
            expect(() => assertHostedRouteSafety(unreadyPluginMgmtApp, 'hosted')).not.toThrow();
            await expect(
                startServer({ profile: 'hosted', serverInstance: unreadyPluginMgmtApp }),
            ).rejects.toThrow(/Hosted startup validation failed:.*customer plugin/);
            expect(pluginMgmtListenSpy).not.toHaveBeenCalled();
        } finally {
            await unreadyPluginMgmtApp.close();
        }

        // Clean hosted server boots through ready() + assertHostedRouteSafety cleanly without binding a real socket
        const cleanHostedApp = buildServer({
            profile: 'hosted',
            workloadTokens: [TEST_WORKLOAD_TOKEN],
            operatorTokens: [TEST_OPERATOR_TOKEN],
        });
        vi.spyOn(cleanHostedApp, 'listen').mockResolvedValue('http://0.0.0.0:0');

        try {
            await expect(
                startServer({ profile: 'hosted', serverInstance: cleanHostedApp }),
            ).resolves.toBeUndefined();
        } finally {
            await cleanHostedApp.close();
        }
    });
});
