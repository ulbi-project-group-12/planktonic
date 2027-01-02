// UL-316: what a change of the move rules writes over what is stored, and which column each move is
// said to use. The row lock and two admins at once are in test/integration/project-repos.int-spec.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuditService } from '../../core/audit/audit.service.js';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import { ProjectReposRepository } from './project-repos.repository.js';

const SCOPE = { projectId: 'project', workspaceId: 'workspace', userId: 'alice' };
const CONNECTED = { id: 'repo', projectId: 'project', repoId: 7n, installationId: 11n };
const record = vi.fn<AuditService['record']>();
const AUDIT = { record } as unknown as AuditService;
const beforeAccessChange = vi.fn(() => Promise.resolve());
const GUARDS = { canManage: () => true, canReadChannel: () => true, beforeAccessChange };

function setup(rules: object, order: string[] = []) {
  const update = vi.fn(() => {
    order.push('update');
    return Promise.resolve({});
  });
  const repo = { id: 'repo', repoId: 7n, rules, visibility: 'CHANNEL', notifyChannelId: 'prs' };
  const channel = {
    workspaceId: 'workspace',
    projectId: 'project',
    type: 'PUBLIC',
    archivedAt: null,
  };
  const answers = [[{ role: 'MEMBER' }], [{ role: 'ADMIN' }], [repo], [channel], []];
  const tx = {
    // Answers in the order of the statements; the lock of the account's row (UL-565) answers nothing.
    $queryRaw: (sql: TemplateStringsArray) =>
      Promise.resolve(sql[0]?.includes('FROM users') ? [] : answers.shift()),
    projectRepo: { update },
  };
  const repository = new ProjectReposRepository(
    {
      $transaction: (work: (client: typeof tx) => unknown) => work(tx),
    } as unknown as PrismaService,
    AUDIT,
  );
  return { repository, update, tx };
}

beforeEach(() => {
  beforeAccessChange.mockReset().mockResolvedValue(undefined);
  record.mockReset().mockResolvedValue({ id: 'record' });
});

describe('ProjectReposRepository, move rules (UL-316)', () => {
  it('writes the switch over the stored ones and keeps a key it does not know', async () => {
    const { repository, update } = setup({ prOpenedToReview: false, later: true });
    const changes = { rules: { prMergedToDone: false }, repoId: '7' };
    await expect(repository.update(SCOPE, changes, GUARDS)).resolves.toBe('done');
    expect(update).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'repo' },
      data: { rules: { prOpenedToReview: false, prMergedToDone: false, later: true } },
    });
  });

  it('leaves the rules alone on any other change', async () => {
    const { repository, update } = setup({ prOpenedToReview: false });
    await repository.update(SCOPE, { visibility: 'PROJECT', repoId: '7' }, GUARDS);
    expect(update).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'repo' },
      data: { visibility: 'PROJECT' },
    });
  });

  it('names the first column of each category, or none', async () => {
    const findFirst = vi.fn(({ where }: { where: { category: string } }) =>
      Promise.resolve(where.category === 'REVIEW' ? { id: 'c', name: 'Check' } : null),
    );
    const repository = new ProjectReposRepository(
      {
        boardColumn: { findFirst },
      } as unknown as PrismaService,
      AUDIT,
    );
    await expect(repository.findRuleTargets('project')).resolves.toEqual({
      review: { name: 'Check' },
      done: null,
    });
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { position: 'asc' } }),
    );
  });
});

describe('ProjectReposRepository, who sees the repository (UL-333)', () => {
  it.each([
    ['a visibility', { visibility: 'PROJECT' as const }],
    ['a channel', { notifyChannelId: 'other' }],
  ])('announces %s before it is written, in the transaction', async (_, changes) => {
    const order: string[] = [];
    const { repository, tx } = setup({}, order);
    beforeAccessChange.mockImplementationOnce(() => {
      order.push('announced');
      return Promise.resolve();
    });
    await expect(repository.update(SCOPE, changes, GUARDS)).resolves.toBe('done');
    expect(order).toEqual(['announced', 'update']);
    expect(beforeAccessChange).toHaveBeenCalledExactlyOnceWith('repo', tx);
  });

  it.each([
    ['rules', { rules: { prMergedToDone: false }, repoId: '7' }],
    ['the same visibility and channel', { visibility: 'CHANNEL' as const, notifyChannelId: 'prs' }],
    ['a choice made for another repository', { visibility: 'PROJECT' as const, repoId: '8' }],
  ])('says nothing for %s', async (_, changes) => {
    await setup({}).repository.update(SCOPE, changes, GUARDS);
    expect(beforeAccessChange).not.toHaveBeenCalled();
  });

  it.each([
    ['announces a disconnect before the delete, in the transaction', [CONNECTED], 1],
    ['says nothing when no repository is connected', [], 0],
  ])('%s', async (_, connected, times) => {
    const order: string[] = [];
    const answers = [[{ role: 'MEMBER' }], [{ role: 'ADMIN' }], connected];
    record.mockImplementation(() => {
      order.push('recorded');
      return Promise.resolve({ id: 'record' });
    });
    const deleteMany = vi.fn(() => {
      order.push('delete');
      return Promise.resolve({ count: 1 });
    });
    const tx = {
      $queryRaw: (sql: TemplateStringsArray) =>
        Promise.resolve(sql[0]?.includes('FROM users') ? [] : answers.shift()),
      projectRepo: { deleteMany },
    };
    const repository = new ProjectReposRepository(
      {
        $transaction: (work: (client: typeof tx) => unknown) => work(tx),
      } as unknown as PrismaService,
      AUDIT,
    );
    beforeAccessChange.mockImplementation(() => {
      order.push('announced');
      return Promise.resolve();
    });
    await expect(repository.disconnect(SCOPE, GUARDS.canManage, beforeAccessChange)).resolves.toBe(
      'done',
    );
    expect(order).toEqual(times === 0 ? [] : ['announced', 'delete', 'recorded']);
    expect(beforeAccessChange).toHaveBeenCalledTimes(times);
    expect(record).toHaveBeenCalledTimes(times);
    if (times === 1) {
      expect(beforeAccessChange).toHaveBeenCalledWith('repo', tx);
      // The same record as of a connection the system ends (UL-1024).
      expect(record).toHaveBeenCalledWith(tx, {
        actor: { kind: 'user', userId: 'alice' },
        action: 'github.repo_disconnected',
        target: { type: 'project', id: 'project' },
        before: { repoId: 7n, installationId: 11n },
        reason: undefined,
      });
    }
  });
});

describe('ProjectReposRepository, connecting (UL-1024)', () => {
  it.each([
    ['refuses an installation that is gone by now', [], 'installation_gone', 0],
    ['connects while it holds the installation', [{ id: 11n }], 'done', 1],
  ])('%s', async (_, installation, outcome, inserts) => {
    const createMany = vi.fn(() => Promise.resolve({ count: 1 }));
    const channel = {
      workspaceId: 'workspace',
      projectId: 'project',
      type: 'PUBLIC',
      archivedAt: null,
    };
    const answers: [string, unknown[]][] = [
      ['FROM users', []],
      ['FROM github_installations', installation],
      ['FROM channels', [channel]],
      ['FROM workspace_members', [{ role: 'MEMBER' }]],
      ['FROM project_members', [{ role: 'ADMIN' }]],
    ];
    const tx = {
      $queryRaw: (sql: TemplateStringsArray) =>
        Promise.resolve(answers.find(([table]) => sql.join('').includes(table))?.[1] ?? []),
      projectRepo: { findUnique: () => Promise.resolve(null), createMany },
    };
    const repository = new ProjectReposRepository(
      {
        $transaction: (work: (client: typeof tx) => unknown) => work(tx),
      } as unknown as PrismaService,
      AUDIT,
    );
    const repo = {
      installationId: '11',
      repoId: '7',
      notifyChannelId: 'prs',
      fullName: 'acme/web',
      isPrivate: true,
    };
    await expect(repository.connect(SCOPE, repo, GUARDS)).resolves.toBe(outcome);
    expect(createMany).toHaveBeenCalledTimes(inserts);
  });
});
