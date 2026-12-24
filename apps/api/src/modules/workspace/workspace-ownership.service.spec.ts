import { Prisma, WsRole } from '../../generated/prisma/client.js';
import { describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../core/access/access.service.js';
import type { AuditService } from '../../core/audit/audit.service.js';
import { apiError } from '../../core/errors/api-error.js';
import type { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import type { ReauthService } from '../auth/reauth/reauth.service.js';
import type { WorkspaceOwnershipRepository } from './workspace-ownership.repository.js';
import { WorkspaceOwnershipService } from './workspace-ownership.service.js';

const workspaceId = '019a8f00-0000-7000-8000-000000000004';
const ownerId = '019a8f00-0000-7000-8000-000000000001';
const targetId = '019a8f00-0000-7000-8000-00000000000a';
const caller = { userId: ownerId, sessionId: 'session', request: { ip: '10.0.0.1' } };
const at = new Date('2026-12-23T10:00:00.000Z');
const newOwner = { userId: targetId, name: 'Ada', role: WsRole.OWNER };

function setup() {
  const transfer = vi
    .fn<WorkspaceOwnershipRepository['transfer']>()
    .mockResolvedValue({ outcome: 'transferred', owner: newOwner, at });
  const can = vi.fn<AccessService['can']>().mockResolvedValue(true);
  const getWorkspaceRole = vi.fn<AccessService['getWorkspaceRole']>().mockResolvedValue('MEMBER');
  const requireRecent = vi.fn<ReauthService['requireRecent']>().mockResolvedValue(undefined);
  const record = vi.fn<AuditService['record']>().mockResolvedValue({ id: 'audit' });
  const publish = vi.fn<RealtimePublisher['publish']>();
  const service = new WorkspaceOwnershipService(
    {
      findWorkspace: vi.fn().mockResolvedValue({ id: workspaceId, slug: 'team' }),
      transfer,
    } as unknown as WorkspaceOwnershipRepository,
    { can, getWorkspaceRole } as unknown as AccessService,
    { requireRecent } as unknown as ReauthService,
    { record } as unknown as AuditService,
    { publish } as unknown as RealtimePublisher,
  );
  return { service, transfer, can, getWorkspaceRole, requireRecent, record, publish };
}

describe('WorkspaceOwnershipService.transfer', () => {
  it('records the transfer in its transaction and tells both people after the commit', async () => {
    const { service, transfer, record, publish } = setup();
    const tx = {} as Prisma.TransactionClient;
    transfer.mockImplementation(async (_workspace, _owner, _target, _role, onTransferred) => {
      await onTransferred(tx);
      expect(publish).not.toHaveBeenCalled();
      return { outcome: 'transferred', owner: newOwner, at };
    });

    await expect(service.transfer('team', targetId.toUpperCase(), caller)).resolves.toEqual(
      newOwner,
    );
    expect(transfer).toHaveBeenCalledExactlyOnceWith(
      workspaceId,
      ownerId,
      targetId,
      'MEMBER',
      expect.any(Function),
    );
    expect(record).toHaveBeenCalledExactlyOnceWith(
      tx,
      expect.objectContaining({
        action: 'workspace.ownership.transfer',
        subjectUserId: targetId,
        before: { ownerId },
        after: { ownerId: targetId },
        request: caller.request,
      }),
    );
    const event = { workspaceSlug: 'team', kind: 'role', at: at.toISOString() };
    expect(publish.mock.calls).toEqual([
      [`user:${ownerId}`, 'workspace:changed', event],
      [`user:${targetId}`, 'workspace:changed', event],
    ]);
  });

  it('refuses before it asks to confirm the identity, and asks before it writes', async () => {
    const { service, transfer, can, requireRecent } = setup();
    can.mockImplementation((_user, permission) => Promise.resolve(permission === 'workspace.read'));
    await expect(service.transfer('team', targetId, caller)).rejects.toMatchObject({ status: 403 });
    expect(requireRecent).not.toHaveBeenCalled();

    can.mockResolvedValue(true);
    requireRecent.mockRejectedValue(apiError(403, 'auth.reauth_required'));
    await expect(service.transfer('team', targetId, caller)).rejects.toMatchObject({
      response: { code: 'auth.reauth_required' },
    });
    expect(requireRecent).toHaveBeenCalledExactlyOnceWith(ownerId, 'session');
    expect(transfer).not.toHaveBeenCalled();
  });

  it('answers a repeat with the owner and announces nothing', async () => {
    const { service, transfer, getWorkspaceRole, requireRecent, publish } = setup();
    getWorkspaceRole.mockResolvedValue('OWNER');
    transfer.mockResolvedValue({ outcome: 'already_owner', owner: newOwner, at });

    await expect(service.transfer('team', targetId, caller)).resolves.toEqual(newOwner);
    expect(requireRecent).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('refuses the caller as the target before it reads any role', async () => {
    const { service, transfer, getWorkspaceRole } = setup();
    await expect(service.transfer('team', ownerId.toUpperCase(), caller)).rejects.toMatchObject({
      status: 403,
      response: { code: 'workspace.transfer_forbidden' },
    });
    expect(getWorkspaceRole).not.toHaveBeenCalled();
    expect(transfer).not.toHaveBeenCalled();
  });

  it('answers a repeat whose first request commits between the two reads of the roles', async () => {
    const { service, transfer, can, getWorkspaceRole, requireRecent, publish } = setup();
    getWorkspaceRole.mockResolvedValueOnce('MEMBER').mockResolvedValue('OWNER');
    can.mockImplementation((_user, permission) => Promise.resolve(permission === 'workspace.read'));
    transfer.mockResolvedValue({ outcome: 'already_owner', owner: newOwner, at });

    await expect(service.transfer('team', targetId, caller)).resolves.toEqual(newOwner);
    // OWNER as the checked role: the identity was not confirmed, so nothing may be transferred.
    expect(transfer.mock.calls[0]?.[3]).toBe('OWNER');
    expect(requireRecent).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();

    // An ordinary member still learns nothing more than before.
    getWorkspaceRole.mockResolvedValueOnce('MEMBER');
    transfer.mockResolvedValue('forbidden');
    await expect(service.transfer('team', targetId, caller)).rejects.toMatchObject({ status: 403 });
  });

  it.each([
    ['forbidden', 403, 'workspace.transfer_forbidden'],
    ['member_not_found', 404, 'workspace.member_not_found'],
    ['conflict', 409, 'workspace.member_changed'],
  ] as const)('answers %s under the locks with %i %s', async (outcome, status, code) => {
    const { service, transfer, publish } = setup();
    transfer.mockResolvedValue(outcome);
    await expect(service.transfer('team', targetId, caller)).rejects.toMatchObject({
      status,
      response: { code },
    });
    expect(publish).not.toHaveBeenCalled();
  });

  it('keeps the answer when the event cannot be sent, and runs a deadlock victim again', async () => {
    const { service, transfer, publish } = setup();
    publish.mockImplementation(() => {
      throw new Error('redis down');
    });
    transfer.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('deadlock', { code: 'P2034', clientVersion: 'x' }),
    );
    await expect(service.transfer('team', targetId, caller)).resolves.toEqual(newOwner);
    expect(transfer).toHaveBeenCalledTimes(2);
  });
});
