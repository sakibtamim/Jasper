import { FastifyPluginAsync } from 'fastify';

import { RUNTIME_PROFILE } from '../../config/env.js';

/**
 * Runtime workload telemetry routes for single-cell v1.
 * Multi-shard lease/drain state is deferred; status reports honest single-cell process liveness.
 */
const workloadRoutes: FastifyPluginAsync = async (fastify) => {
    const workloadAuthConfig = {
        auth: {
            allowedPrincipals: ['runtime_workload' as const, 'staff' as const],
            action: 'workload:telemetry',
        },
    };

    fastify.post(
        '/api/workload/heartbeat',
        { config: workloadAuthConfig },
        async (request, _reply) => {
            const body = request.body as Record<string, unknown> | undefined;
            return {
                acknowledged: true,
                timestamp: new Date().toISOString(),
                echo: body?.epoch,
            };
        },
    );

    fastify.get(
        '/api/workload/status',
        { config: workloadAuthConfig },
        async (_request, _reply) => {
            return {
                status: 'active',
                mode: 'single-cell',
                runtimeProfile: RUNTIME_PROFILE,
                uptime: process.uptime(),
                timestamp: new Date().toISOString(),
            };
        },
    );
};

export default workloadRoutes;
