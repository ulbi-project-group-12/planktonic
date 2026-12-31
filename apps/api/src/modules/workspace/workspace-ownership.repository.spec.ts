import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import { Prisma, WsRole } from '../../generated/prisma/client.js';
import { WorkspaceOwnershipRepository } from './workspace-ownership.repository.js';

const WORKSPACE = { id: '019a8f00-0000-7000-8000-000000000004', slug: 'team' };
const OWNER = '019a8f00-0000-7000-8000-000000000001';
const TARGET = '019a8f00-0000-7000-8000-00000000000a';
const AT = new Date('2026-12-31T06:00:00.000Z');

interface Facts {
  /** Who is the owner when the workspace is read, before any lock. */
  ownersBefore?: string[] | null;
  /** What the rows hold once they are locked. */
  roles?: Record<string, WsRole>;
  blocked?: string[];
}

function setup({
  ownersBefore = [OWNER],
  roles = { [OWNER]: WsRole.OWNER, [TARGET]: WsRole.MEMBER },
  blocked = [OWNER],
}: Facts = {}) {
  const locks: string[] = [];
  const update = vi.fn().mockResolvedValue({});
  const tx = {
    $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
      const { text } = Prisma.sql(strings, ...values);
      if (text.includes('clock_timestamp')) return Promise.resolve([{ at: AT }]);
      locks.push(text.replace(/\s+/g, ' ').trim());
      if (text.includes('FROM users')) {
        return Promise.resolve(
          [OWNER, TARGET].map((id) => ({
            id,
            name: 'Ada',
            deactivated_at: blocked.includes(id) ? AT : null,
          })),
        );
      }
      return Promise.resolve(Object.entries(roles).map(([user_id, role]) => ({ user_id, role })));
    },
    workspace: {
      findUnique: vi
        .fn()
        .mockResolvedValue(
          ownersBefore && { ...WORKSPACE, members: ownersBefore.map((userId) => ({ userId })) },
        ),
    },
    workspaceMember: { update },
  };
  const repository = new WorkspaceOwnershipRepository({} as PrismaService);
  const replace = () => repository.replaceBlockedOwner(tx as never, WORKSPACE.id, TARGET);
  return { replace, update, locks };
}

describe('WorkspaceOwnershipRepository.replaceBlockedOwner (UL-1097)', () => {
  it('locks the accounts, blocked ones too, then the memberships, and swaps the roles', async () => {
    const { replace, update, locks } = setup();

    await expect(replace()).resolves.toEqual({
      outcome: 'transferred',
      owner: { userId: TARGET, name: 'Ada', role: WsRole.OWNER },
      at: AT,
      workspace: WORKSPACE,
      formerOwnerId: OWNER,
    });

    expect(locks).toHaveLength(2);
    expect(locks[0]).toMatch(/FROM users WHERE id IN \([^)]+\) ORDER BY id FOR SHARE$/);
    expect(locks[1]).toMatch(/FROM workspace_members .* ORDER BY user_id FOR UPDATE$/);
    const written = update.mock.calls.map(
      ([call]) => call as { where: { workspaceId_userId: { userId: string } }; data: object },
    );
    expect(written.map(({ where, data }) => [where.workspaceId_userId.userId, data])).toEqual([
      [OWNER, { role: WsRole.ADMIN }],
      [TARGET, { role: WsRole.OWNER }],
    ]);
  });

  it.each<[string, Facts, string]>([
    ['the owner was unblocked meanwhile', { blocked: [] }, 'owner_active'],
    ['the target was blocked meanwhile', { blocked: [OWNER, TARGET] }, 'member_not_found'],
    ['the target left meanwhile', { roles: { [OWNER]: WsRole.OWNER } }, 'member_not_found'],
    [
      'another transfer came first',
      { roles: { [OWNER]: WsRole.ADMIN, [TARGET]: WsRole.MEMBER } },
      'conflict',
    ],
    ['the workspace has two owners', { ownersBefore: [OWNER, TARGET] }, 'conflict'],
    ['the workspace has no owner', { ownersBefore: [] }, 'conflict'],
    ['there is no such workspace', { ownersBefore: null }, 'workspace_not_found'],
  ])('writes nothing when %s', async (_name, facts, outcome) => {
    const { replace, update } = setup(facts);
    await expect(replace()).resolves.toBe(outcome);
    expect(update).not.toHaveBeenCalled();
  });

  it('answers a repeat of the same transfer without a write', async () => {
    const { replace, update } = setup({
      roles: { [OWNER]: WsRole.ADMIN, [TARGET]: WsRole.OWNER },
    });
    await expect(replace()).resolves.toMatchObject({ outcome: 'already_owner' });
    expect(update).not.toHaveBeenCalled();
  });
});
