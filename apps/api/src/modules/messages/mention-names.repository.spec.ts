import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import { findMentionNames, namedPlainText } from './mention-names.repository.js';

const ANN = '0193a6f2-7c1e-7d4b-9a2f-3e5c8b1d0f42';
const BOB = '0193a6f2-7c1e-7d4b-9a2f-3e5c8b1d0f43';
const WORKSPACE = '00000000-0000-7000-8000-000000000005';

describe('findMentionNames (UL-846)', () => {
  const setup = () => {
    const findMany = vi.fn().mockResolvedValue([{ id: ANN, name: 'Ann' }]);
    return { findMany, prisma: { user: { findMany } } as unknown as PrismaService };
  };

  it('asks once for the distinct ids of all the bodies, members of the workspace only', async () => {
    const { findMany, prisma } = setup();
    const names = await findMentionNames(prisma, WORKSPACE, [
      `<@${ANN}> <@${ANN.toUpperCase()}>`,
      `<@${BOB}> <@${ANN}>`,
    ]);
    expect(names).toEqual(new Map([[ANN, 'Ann']]));
    expect(findMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: { in: [ANN, BOB] }, workspaceMemberships: { some: { workspaceId: WORKSPACE } } },
      select: { id: true, name: true },
    });
  });

  it('asks nothing when no body mentions anyone', async () => {
    const { findMany, prisma } = setup();
    expect(await findMentionNames(prisma, WORKSPACE, ['hi <!here>'])).toEqual(new Map());
    expect(findMany).not.toHaveBeenCalled();
  });

  it('keeps the stored text of a message whose mentions have no name', () => {
    const names = new Map([[ANN, 'Ann']]);
    expect(namedPlainText(`hi <@${BOB}>`, 'stored', names)).toBe('stored');
    expect(namedPlainText(`hi <@${ANN}>`, 'stored', names)).toBe('hi @Ann');
  });
});
