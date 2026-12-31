import { describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../../core/access/access.service.js';
import type { PrismaService } from '../../../core/prisma/prisma.service.js';
import { AiSourcesRepository } from '../ai-sources.repository.js';
import { AiTaskSources } from './ai-task-sources.js';

const reader = { userId: 'u', workspaceId: 'w' };

function setup(projectIds: string[]) {
  const findMany = vi.fn().mockResolvedValue([]);
  const repository = new AiSourcesRepository({ task: { findMany } } as unknown as PrismaService);
  const listContentReadableProjectIds = vi.fn().mockResolvedValue(projectIds);
  const access = { listContentReadableProjectIds } as unknown as AccessService;
  return { sources: new AiTaskSources(repository, access), findMany };
}

describe('AiTaskSources (UL-391)', () => {
  it('asks only for tasks of the projects the reader may read, in this workspace', async () => {
    const { sources, findMany } = setup(['p1']);

    await sources.read(reader, ['t1']);

    expect(findMany).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: { id: { in: ['t1'] }, projectId: { in: ['p1'] }, project: { workspaceId: 'w' } },
      }),
    );
  });

  it('reads no task for a reader of no project, a workspace admin outside them too', async () => {
    const { sources, findMany } = setup([]);

    await expect(sources.read(reader, ['t1'])).resolves.toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
  });
});
