// What a failed write of the AI settings says (UL-950). The writes themselves run on a real database in
// test/integration/workspace-ai-settings.int-spec.ts.
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { Prisma } from '../../generated/prisma/client.js';
import { WorkspaceAiSettingsRepository } from './workspace-ai-settings.repository.js';

const SEALED = 'v1:sealed-key-ul950';
const ROW = { apiKeyCiphertext: SEALED };
const clientVersion = '7';

describe('WorkspaceAiSettingsRepository.save', () => {
  it.each([
    [
      'a refused row',
      new Prisma.PrismaClientKnownRequestError('refused', {
        ...{ code: 'P2004', clientVersion, meta: { detail: `Failing row contains (${SEALED})` } },
      }),
      'P2004',
    ],
    [
      'arguments it did not take',
      new Prisma.PrismaClientValidationError(`Invalid: ${SEALED}`, { clientVersion }),
      'PrismaClientValidationError',
    ],
  ])('fails on %s without the sealed key', async (_what, thrown, code) => {
    const tx = {
      $queryRaw: () => Promise.resolve([{ id: 'u', role: 'OWNER' }]),
      workspaceAiSettings: {
        findUnique: () => Promise.resolve(null),
        upsert: () => Promise.reject(thrown),
      },
    };
    const prisma = { $transaction: (run: (client: unknown) => unknown) => run(tx) };
    const write = { workspaceId: 'w', userId: 'u', canUpdate: () => true };

    const error: unknown = await new WorkspaceAiSettingsRepository(prisma as never)
      .save(
        write,
        () => ROW as never,
        () => Promise.resolve(),
      )
      .catch((caught: unknown) => caught);

    expect((error as Error).message).toContain(code);
    expect(inspect(error, { depth: 10, showHidden: true })).not.toContain(SEALED);
  });
});
