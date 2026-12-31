import { HttpException, Logger } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WsRole } from '../../generated/prisma/client.js';
import type { WorkspaceOwnershipRepository } from '../workspace/workspace-ownership.repository.js';
import type { LockedCaller } from './admin-user-actions.repository.js';
import { AdminWorkspaceOwnershipService } from './admin-workspace-ownership.service.js';

const WORKSPACE_ID = '01936b2e-0000-7000-8000-000000000001';
const FORMER = '01936b2e-0000-7000-8000-00000000000a';
const NEXT = '01936b2e-0000-7000-8000-00000000000b';
const REASON = 'The owner was banned for spam';
const AT = new Date('2026-12-31T06:00:00.000Z');
const TX = { name: 'transaction' };
const caller = {
  userId: '01936b2e-0000-7000-8000-000000000003',
  sessionId: '01936b2e-0000-7000-8000-000000000002',
  request: { requestId: 'req-1', ip: null, userAgent: null },
  route: { method: 'POST', originalUrl: '/api/admin/workspaces/x/ownership' },
};
const inMode: LockedCaller = {
  platformRole: 'PLATFORM_ADMIN',
  totpEnabledAt: AT,
  adminModeUntil: new Date(Date.now() + 60 * 60 * 1000),
};
const owner = { userId: NEXT, name: 'Ada', role: WsRole.OWNER };
const replaced = {
  outcome: 'transferred' as const,
  owner,
  at: AT,
  workspace: { id: WORKSPACE_ID, slug: 'team' },
  formerOwnerId: FORMER,
};

let steps: string[];
beforeEach(() => {
  steps = [];
});

function setup(
  result: Awaited<ReturnType<WorkspaceOwnershipRepository['replaceBlockedOwner']>> = replaced,
  admin: LockedCaller | null = inMode,
) {
  const step =
    <T>(name: string, value: T) =>
    () => {
      steps.push(name);
      return Promise.resolve(value);
    };
  const replaceBlockedOwner = vi.fn(step('replace', result));
  const announce = vi.fn(() => void steps.push('announce'));
  const record = vi.fn(step('audit', { id: 'audit' }));
  const service = new AdminWorkspaceOwnershipService(
    {
      transaction: async (work: (tx: unknown) => Promise<unknown>) => {
        const value = await work(TX);
        steps.push('commit');
        return value;
      },
      lockCaller: vi.fn(step('lock admin', admin)),
    } as never,
    { replaceBlockedOwner } as never,
    { announce } as never,
    { record } as never,
  );
  const log = vi.spyOn(Logger.prototype, 'log').mockReset().mockReturnValue(undefined);
  return { service, replaceBlockedOwner, announce, record, log };
}

async function refusal(promise: Promise<unknown>) {
  const error: unknown = await promise.catch((caught: unknown) => caught);
  if (!(error instanceof HttpException)) throw new Error('Expected a refusal');
  return [error.getStatus(), (error.getResponse() as { code?: string }).code];
}

describe('AdminWorkspaceOwnershipService.transfer', () => {
  const body = { userId: NEXT.toUpperCase(), reason: REASON };

  it('locks the admin first, journals in the transaction, tells both people after it', async () => {
    const { service, replaceBlockedOwner, announce, record, log } = setup();

    await expect(service.transfer(WORKSPACE_ID, body, caller)).resolves.toEqual(owner);

    expect(steps).toEqual(['lock admin', 'replace', 'audit', 'commit', 'announce']);
    expect(replaceBlockedOwner).toHaveBeenCalledExactlyOnceWith(TX, WORKSPACE_ID, NEXT);
    expect(record).toHaveBeenCalledExactlyOnceWith(TX, {
      actor: { kind: 'user', userId: caller.userId, sessionId: caller.sessionId },
      action: 'admin.workspace.ownership_transfer',
      target: { type: 'workspace', id: WORKSPACE_ID },
      subjectUserId: NEXT,
      reason: REASON,
      request: caller.request,
      before: { ownerId: FORMER },
      after: { ownerId: NEXT },
    });
    expect(announce).toHaveBeenCalledExactlyOnceWith('team', [FORMER, NEXT], AT);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/spam|Ada/);
  });

  it('answers a repeat with the owner and writes and tells nothing', async () => {
    const { service } = setup({ ...replaced, outcome: 'already_owner' });
    await expect(service.transfer(WORKSPACE_ID, body, caller)).resolves.toEqual(owner);
    expect(steps).toEqual(['lock admin', 'replace', 'commit']);
  });

  it.each([
    ['workspace_not_found', 404, 'admin.workspace_not_found'],
    ['member_not_found', 404, 'workspace.member_not_found'],
    ['owner_active', 409, 'admin.workspace_owner_active'],
    ['conflict', 409, 'workspace.member_changed'],
  ] as const)('answers %s with %i %s', async (result, status, code) => {
    const { service } = setup(result);
    expect(await refusal(service.transfer(WORKSPACE_ID, body, caller))).toEqual([status, code]);
    expect(steps).toEqual(['lock admin', 'replace']);
  });

  it.each([
    ['session', null, 401],
    ['role', { ...inMode, platformRole: null }, 404],
    ['second factor', { ...inMode, totpEnabledAt: null }, 403],
    ['Admin Mode', { ...inMode, adminModeUntil: null }, 403],
  ])('refuses an admin who lost the %s since the guard', async (_name, admin, status) => {
    const { service } = setup(replaced, admin);
    expect((await refusal(service.transfer(WORKSPACE_ID, body, caller)))[0]).toBe(status);
    expect(steps).toEqual(['lock admin']);
  });
});
