import type { ExecutionContext, HttpException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { MaintenanceGuard } from './maintenance.guard.js';
import { settingsStub } from './settings.testing.js';

function http(method: string, originalUrl: string): ExecutionContext {
  return {
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => ({ method, originalUrl }) }),
  } as unknown as ExecutionContext;
}

describe('MaintenanceGuard', () => {
  const on = new MaintenanceGuard(settingsStub({ 'maintenance.enabled': true }));
  const off = new MaintenanceGuard(settingsStub());

  it('lets everything through while maintenance is off', () => {
    expect(off.canActivate(http('POST', '/api/workspaces'))).toBe(true);
  });

  it('answers 503 service.maintenance to writes while it is on', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      let caught: unknown;
      try {
        on.canActivate(http(method, '/api/channels/c/messages'));
      } catch (error) {
        caught = error;
      }
      const exception = caught as HttpException;
      expect(exception.getStatus()).toBe(503);
      expect(exception.getResponse()).toMatchObject({ code: 'service.maintenance' });
    }
  });

  it('keeps reads, sign-in and the admin working', () => {
    expect(on.canActivate(http('GET', '/api/workspaces'))).toBe(true);
    expect(on.canActivate(http('HEAD', '/api/health'))).toBe(true);
    expect(on.canActivate(http('POST', '/api/auth/login'))).toBe(true);
    expect(on.canActivate(http('PUT', '/api/admin/settings/maintenance.enabled'))).toBe(true);
  });

  it('does not touch websocket and other contexts', () => {
    const ws = { getType: () => 'ws' } as unknown as ExecutionContext;
    expect(on.canActivate(ws)).toBe(true);
  });
});
