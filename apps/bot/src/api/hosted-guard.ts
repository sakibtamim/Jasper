import { RuntimeProfile } from '@jasper/types';
import { FastifyInstance, FastifyPluginAsync } from 'fastify';

import { RUNTIME_PROFILE } from '../config/env.js';

export const FORBIDDEN_HOSTED_ROUTE_PATTERNS: { name: string; pattern: RegExp }[] = [
    { name: 'legacy /api/auth/*', pattern: /^\/api\/auth(\/.*)?$/ },
    { name: 'DevTools /api/devtools/*', pattern: /^\/api\/devtools(\/.*)?$/ },
    { name: 'global dashboard status', pattern: /^\/api\/status$/ },
    { name: 'global dashboard queues', pattern: /^\/api\/queues$/ },
    { name: 'global dashboard cache', pattern: /^\/api\/cache$/ },
    { name: 'global dashboard logs', pattern: /^\/api\/logs$/ },
    { name: 'global dashboard stats', pattern: /^\/api\/stats$/ },
    { name: 'customer plugin install', pattern: /^\/api\/plugins\/install$/ },
    { name: 'customer plugin storage', pattern: /^\/api\/plugins\/[^/]+\/storage(\/.*)?$/ },
    { name: 'customer plugin toggle', pattern: /^\/api\/plugins\/[^/]+\/toggle$/ },
];

/**
 * Checks whether a given route URL is prohibited under the hosted runtime profile.
 */
export function isForbiddenHostedRoute(url: string): { forbidden: boolean; ruleName?: string } {
    const cleanUrl = url.split('?')[0];
    for (const rule of FORBIDDEN_HOSTED_ROUTE_PATTERNS) {
        if (rule.pattern.test(cleanUrl)) {
            return { forbidden: true, ruleName: rule.name };
        }
    }
    return { forbidden: false };
}

export interface HostedGuardOptions {
    profile?: RuntimeProfile;
}

const recordedRoutesByServer = new WeakMap<FastifyInstance, Set<string>>();

/**
 * Reconstructs full route paths from Fastify's `printRoutes()` tree output
 * (supports both `commonPrefix: true` and `commonPrefix: false`, including
 * nested trees under `/` and nested sub-routes like `/storage/:filename`).
 */
export function extractRouteUrlsFromPrintRoutes(printed: string): string[] {
    const urls: string[] = [];
    const stack: Array<{ indent: number; segment: string }> = [];

    for (const rawLine of printed.split('\n')) {
        const match = rawLine.match(/^([│├└─\s]*)(.+?)\s*$/);
        if (!match) continue;

        const prefix = match[1];
        const rest = match[2];
        if (!rest) continue;

        const indent = prefix.length;
        const methodIdx = rest.indexOf(' (');
        const hasMethods = methodIdx !== -1;
        const segment = (hasMethods ? rest.slice(0, methodIdx) : rest).trim();
        if (!segment) continue;

        while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
            stack.pop();
        }
        stack.push({ indent, segment });

        if (hasMethods) {
            const fullPath = stack.map((entry) => entry.segment).join('');
            if (fullPath.startsWith('/')) {
                urls.push(fullPath);
            }
        }
    }

    return urls;
}

/**
 * Fastify plugin that tracks all registered routes for safety inspection and
 * fails closed on startup if any legacy or dangerous routes are registered
 * when running under the 'hosted' runtime profile.
 */
export const hostedGuardPlugin: FastifyPluginAsync<HostedGuardOptions> = async (
    fastify: FastifyInstance,
    options: HostedGuardOptions,
) => {
    const profile = options.profile ?? RUNTIME_PROFILE;
    const routes = recordedRoutesByServer.get(fastify) ?? new Set<string>();
    recordedRoutesByServer.set(fastify, routes);

    fastify.addHook('onRoute', (routeOptions) => {
        routes.add(routeOptions.url);
        if (profile !== 'hosted') {
            return;
        }

        const check = isForbiddenHostedRoute(routeOptions.url);
        if (check.forbidden) {
            throw new Error(
                `Hosted runtime profile violation: route "${routeOptions.method} ${routeOptions.url}" (${check.ruleName}) cannot be enabled in hosted profile. Startup aborted.`,
            );
        }
    });
};

(hostedGuardPlugin as unknown as Record<symbol, unknown>)[Symbol.for('skip-override')] = true;

/**
 * Assertion utility to ensure server has no forbidden hosted routes.
 * Uses exact route URL matching via `isForbiddenHostedRoute` against both
 * `onRoute`-recorded paths and `printRoutes({ commonPrefix: false })`.
 * Throws immediately if violations are detected.
 */
export function assertHostedRouteSafety(
    server: FastifyInstance,
    profile: RuntimeProfile = RUNTIME_PROFILE,
): void {
    if (profile !== 'hosted') {
        return;
    }

    const candidateUrls = new Set<string>();

    const recorded = recordedRoutesByServer.get(server);
    if (recorded) {
        for (const url of recorded) {
            candidateUrls.add(url);
        }
    }

    if (typeof server.printRoutes === 'function') {
        const printed = server.printRoutes({ commonPrefix: false });
        for (const url of extractRouteUrlsFromPrintRoutes(printed)) {
            candidateUrls.add(url);
        }
    }

    const forbiddenFound = new Set<string>();
    for (const url of candidateUrls) {
        const check = isForbiddenHostedRoute(url);
        if (check.forbidden && check.ruleName) {
            forbiddenFound.add(`${check.ruleName} (${url})`);
        }
    }

    if (forbiddenFound.size > 0) {
        throw new Error(
            `Hosted startup validation failed: legacy /api/auth/*, DevTools, dashboard, public operations, or customer plugin-management routes remain enabled. Found: ${Array.from(forbiddenFound).join(', ')}`,
        );
    }
}

export default hostedGuardPlugin;
