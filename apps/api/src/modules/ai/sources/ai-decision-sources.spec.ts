import { describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../../core/access/access.service.js';
import type { PrismaService } from '../../../core/prisma/prisma.service.js';
import { AiSourcesRepository } from '../ai-sources.repository.js';
import { AiDecisionSources } from './ai-decision-sources.js';

const reader = { userId: 'u', workspaceId: 'w' };

function setup(projectIds: string[]) {
  const findMany = vi.fn().mockResolvedValue([]);
  const repository = new AiSourcesRepository({
    decision: { findMany },
  } as unknown as PrismaService);
  const listContentReadableProjectIds = vi.fn().mockResolvedValue(projectIds);
  const access = { listContentReadableProjectIds } as unknown as AccessService;
  return { sources: new AiDecisionSources(repository, access), findMany };
}

describe('AiDecisionSources (UL-392)', () => {
  it('asks only for decisions of the projects the reader may read, in this workspace', async () => {
    const { sources, findMany } = setup(['p1']);

    await sources.read(reader, ['d1']);

    expect(findMany).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: { id: { in: ['d1'] }, projectId: { in: ['p1'] }, project: { workspaceId: 'w' } },
      }),
    );
  });

  it('reads none for a reader of no project, a workspace admin outside them too', async () => {
    const { sources, findMany } = setup([]);

    await expect(sources.read(reader, ['d1'])).resolves.toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
  });
});
