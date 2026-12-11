import {
  BadRequestException,
  Get,
  Controller,
  HttpException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host.js';
import { Reflector } from '@nestjs/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RequireAccess } from './access.decorator.js';
import { AccessGuard } from './access.guard.js';
import type { AccessService } from './access.service.js';

const user = { id: 'member' };
const workspaceId = '00000000-0000-4000-8000-000000000001';

@Controller()
@RequireAccess({ kind: 'authenticated' })
class ExampleController {
  @Get()
  index() {}

  @Get(':id')
  @RequireAccess({ kind: 'workspace', permission: 'workspace.update', param: 'id' })
  update() {}

  @Get('create')
  @RequireAccess({ kind: 'permission', permission: 'workspace.create' })
  create() {}

  @Get('admin/settings')
  @RequireAccess({ kind: 'platform', permission: 'platform.settings.read' })
  settings() {}

  @Get('admin/mode')
  @RequireAccess({ kind: 'platform', permission: 'platform.admin_mode', adminMode: 'optional' })
  adminMode() {}
}

describe('AccessGuard', () => {
  const access = {
    can: vi.fn<AccessService['can']>(),
    getWorkspaceRole: vi.fn<AccessService['getWorkspaceRole']>(),
    platformAccess: vi.fn<AccessService['platformAccess']>(),
  };
  const guard = new AccessGuard(new Reflector(), access as unknown as AccessService);

  function context(route: keyof ExampleController, request: object) {
    return new ExecutionContextHost(
      [request],
      ExampleController,
      ExampleController.prototype[route],
    );
  }

  beforeEach(() => {
    access.can.mockReset().mockResolvedValue(false);
    access.getWorkspaceRole.mockReset().mockResolvedValue(null);
    access.platformAccess.mockReset().mockResolvedValue('hidden');
  });

  it('uses controller metadata when the handler has no rule', async () => {
    await expect(guard.canActivate(context('index', { user }))).resolves.toBe(true);
    expect(access.can).not.toHaveBeenCalled();
  });

  it('requires an authenticated user', async () => {
    await expect(guard.canActivate(context('index', {}))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('uses handler metadata and reads the workspace ID from the named route parameter', async () => {
    access.can.mockResolvedValue(true);
    await expect(
      guard.canActivate(context('update', { user, params: { id: workspaceId } })),
    ).resolves.toBe(true);
    expect(access.can).toHaveBeenCalledWith(user, 'workspace.update', { workspaceId });
  });

  it('delegates workspace creation without a workspace ID', async () => {
    access.can.mockResolvedValue(true);
    await expect(guard.canActivate(context('create', { user }))).resolves.toBe(true);
    expect(access.can).toHaveBeenCalledWith(user, 'workspace.create');
  });

  it('rejects an invalid workspace ID before consulting AccessService', async () => {
    await expect(
      guard.canActivate(context('update', { user, params: { id: 'invalid' } })),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(access.can).not.toHaveBeenCalled();
  });

  it('denies a participant without the requested permission', async () => {
    access.getWorkspaceRole.mockResolvedValue('MEMBER');
    await expect(
      guard.canActivate(context('update', { user, params: { id: workspaceId } })),
    ).resolves.toBe(false);
  });

  it('returns 404 when the workspace is not visible to the user', async () => {
    await expect(
      guard.canActivate(context('update', { user, params: { id: workspaceId } })),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  describe('platform routes (ADR-0007 §2)', () => {
    const sessionId = '0193b6f0-0000-7000-8000-00000000000f';
    const request = { user, sessionId, method: 'GET', originalUrl: '/admin/settings?tab=mail' };

    it('answers a caller without the platform permission like a route that does not exist', async () => {
      const refusal = await guard
        .canActivate(context('settings', request))
        .catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(NotFoundException);
      // Nest's own body for an unknown path: no code or wording that would reveal the route.
      expect((refusal as NotFoundException).getResponse()).toEqual(
        new NotFoundException('Cannot GET /admin/settings?tab=mail').getResponse(),
      );
      expect(access.platformAccess).toHaveBeenCalledExactlyOnceWith(
        user,
        'platform.settings.read',
        { sessionId, adminMode: 'required' },
      );
      expect(access.can).not.toHaveBeenCalled();
    });

    it('asks a role holder without 2FA to turn it on', async () => {
      access.platformAccess.mockResolvedValue('two_factor_required');
      const refusal = await guard
        .canActivate(context('settings', request))
        .catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(HttpException);
      expect((refusal as HttpException).getStatus()).toBe(403);
      expect((refusal as HttpException).getResponse()).toMatchObject({
        code: 'platform.two_factor_required',
      });
    });

    it('asks for Admin Mode when the session has not opened it or it expired (ADR-0007 §4)', async () => {
      access.platformAccess.mockResolvedValue('admin_mode_required');
      const refusal = await guard
        .canActivate(context('settings', request))
        .catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(HttpException);
      expect((refusal as HttpException).getStatus()).toBe(403);
      expect((refusal as HttpException).getResponse()).toMatchObject({
        code: 'platform.admin_mode_required',
      });
    });

    it('passes adminMode optional only for the route that manages the mode itself', async () => {
      access.platformAccess.mockResolvedValue('granted');
      await expect(guard.canActivate(context('adminMode', request))).resolves.toBe(true);
      expect(access.platformAccess).toHaveBeenCalledExactlyOnceWith(user, 'platform.admin_mode', {
        sessionId,
        adminMode: 'optional',
      });
    });

    it('lets a granted caller through', async () => {
      access.platformAccess.mockResolvedValue('granted');
      await expect(guard.canActivate(context('settings', request))).resolves.toBe(true);
    });

    it('still requires an authenticated user', async () => {
      await expect(guard.canActivate(context('settings', {}))).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(access.platformAccess).not.toHaveBeenCalled();
    });
  });
});
