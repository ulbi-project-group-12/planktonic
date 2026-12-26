// UL-316: what a change of the move rules writes over what is stored, and which column each move is
// said to use. The row lock and two admins at once are in test/integration/project-repos.int-spec.ts.
import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import { ProjectReposRepository } from './project-repos.repository.js';

const SCOPE = { projectId: 'project', workspaceId: 'workspace', userId: 'alice' };
const GUARDS = { canManage: () => true, canReadChannel: () => true };

function setup(rules: object) {
  const update = vi.fn(() => Promise.resolve({}));
  const answers = [[{ role: 'MEMBER' }], [{ role: 'ADMIN' }], [{ id: 'repo', repoId: 7n, rules }]];
  const tx = {
    $queryRaw: () => Promise.resolve(answers.shift()),
    projectRepo: { update },
  };
  const repository = new ProjectReposRepository({
    $transaction: (work: (client: typeof tx) => unknown) => work(tx),
  } as unknown as PrismaService);
  return { repository, update };
}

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
    const repository = new ProjectReposRepository({
      boardColumn: { findFirst },
    } as unknown as PrismaService);
    await expect(repository.findRuleTargets('project')).resolves.toEqual({
      review: { name: 'Check' },
      done: null,
    });
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { position: 'asc' } }),
    );
  });
});
