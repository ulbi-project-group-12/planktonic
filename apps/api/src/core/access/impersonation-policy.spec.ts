import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { DiscoveryModule, DiscoveryService, MetadataScanner } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { describe, expect, it } from 'vitest';
import { AppModule } from '../../app.module.js';
import {
  IMPERSONATION_SELF_ROUTES,
  impersonationVerdict,
  isForbiddenGet,
  READABLE_GET,
  routeKey,
} from './impersonation-policy.js';

/** Every route of the app as `METHOD /api/template` (Express `:param` syntax). */
async function appRoutes(): Promise<{ method: string; path: string }[]> {
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule, DiscoveryModule],
  }).compile();
  try {
    const discovery = moduleRef.get(DiscoveryService);
    const scanner = new MetadataScanner();
    const routes: { method: string; path: string }[] = [];
    for (const { metatype } of discovery.getControllers()) {
      if (!metatype) continue;
      const base = String(Reflect.getMetadata(PATH_METADATA, metatype) ?? '');
      const prototype = metatype.prototype as Record<string, unknown>;
      for (const name of scanner.getAllMethodNames(prototype)) {
        const handler = prototype[name];
        if (typeof handler !== 'function' || !Reflect.hasMetadata(METHOD_METADATA, handler)) {
          continue;
        }
        const method =
          RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler) as number] ?? 'UNKNOWN';
        const own = String(Reflect.getMetadata(PATH_METADATA, handler) ?? '');
        const path = ['/api', base, own]
          .join('/')
          .replace(/\/+/g, '/')
          .replace(/(.)\/$/, '$1');
        routes.push({ method, path });
      }
    }
    return routes;
  } finally {
    await moduleRef.close();
  }
}

describe('impersonation policy (UL-550, ADR-0007 §7.3)', () => {
  it('classifies every GET route of the app, and names no route that does not exist', async () => {
    const routes = await appRoutes();
    const gets = routes
      .filter(({ method }) => method === 'GET')
      .map((r) => routeKey('GET', r.path));
    expect(gets.length).toBeGreaterThan(0);

    const unclassified = gets.filter(
      (route) =>
        !READABLE_GET.has(route) && !isForbiddenGet(route) && !IMPERSONATION_SELF_ROUTES.has(route),
    );
    expect(unclassified, 'Mark each new GET route in impersonation-policy.ts').toEqual([]);

    const both = gets.filter((route) => READABLE_GET.has(route) && isForbiddenGet(route));
    expect(both).toEqual([]);

    const all = new Set(routes.map((r) => routeKey(r.method, r.path)));
    const stale = [...READABLE_GET, ...IMPERSONATION_SELF_ROUTES].filter((r) => !all.has(r));
    expect(stale, 'impersonation-policy.ts names routes the app no longer has').toEqual([]);
  });

  it('refuses every write of the app but its own stop', async () => {
    const routes = await appRoutes();
    for (const { method, path } of routes) {
      if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') continue;
      const expected = IMPERSONATION_SELF_ROUTES.has(routeKey(method, path))
        ? 'allow'
        : 'read_only';
      expect(impersonationVerdict(method, path), `${method} ${path}`).toBe(expected);
    }
  });

  it.each([
    ['GET', '/api/workspaces/:slug/projects/:key/tasks', 'allow'],
    ['HEAD', '/api/workspaces', 'allow'],
    ['GET', '/api/auth/me', 'forbidden'],
    ['GET', '/api/auth/sessions', 'forbidden'],
    ['GET', '/api/admin/settings', 'forbidden'],
    ['GET', '/api/invites/:token', 'forbidden'],
    ['GET', '/api/workspaces/:slug/projects/:key/decisions', 'forbidden'],
    ['GET', '/api/workspaces/:slug/projects/:key/decisions/:decisionId', 'forbidden'],
    ['GET', '/api/workspaces/:slug/projects/:key/notification-level', 'forbidden'],
    ['POST', '/api/ai/requests', 'read_only'],
    ['GET', '/api/ai/requests/:requestId', 'forbidden'],
    ['GET', '/api/a/route/nobody/marked', 'forbidden'],
    ['POST', '/api/channels/:channelId/messages', 'read_only'],
    ['PATCH', '/api/users/me', 'read_only'],
    ['DELETE', '/api/auth/sessions/:sessionId', 'read_only'],
    ['POST', '/api/auth/impersonation/stop', 'allow'],
    ['GET', '/api/auth/impersonation', 'allow'],
  ] as const)('%s %s → %s', (method, path, verdict) => {
    expect(impersonationVerdict(method, path)).toBe(verdict);
  });
});
