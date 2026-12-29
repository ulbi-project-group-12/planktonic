import { describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../core/access/access.service.js';
import type { ChecklistRepository } from './checklist.repository.js';
import { ChecklistService } from './checklist.service.js';
import type { TasksRepository } from './tasks.repository.js';

const KEY = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const ITEM = { id: '0193a4f2-7c1d-7b3e-8f00-000000000001', text: 'a', done: false, position: 'a0' };

/** The lookup under the lock is covered by `task-checklist.int-spec.ts`. */
describe('adding a checklist item with a request key (UL-592)', () => {
  function setup() {
    const addItem = vi
      .fn<ChecklistRepository['addItem']>()
      .mockResolvedValue({ status: 'added', item: ITEM });
    const service = new ChecklistService(
      {
        findWorkspaceBySlug: () => Promise.resolve({ id: 'workspace' }),
        findProjectByKey: () => Promise.resolve({ id: 'project', key: 'WEB' }),
      } as unknown as TasksRepository,
      { addItem } as unknown as ChecklistRepository,
      { can: () => Promise.resolve(true) } as unknown as AccessService,
    );
    return {
      addItem,
      add: (text: string, clientRequestId?: string | null) =>
        service.addItem('team', 'WEB', 'WEB-1', { text, clientRequestId }, 'user'),
    };
  }

  it('stores the key with a hash that tells the texts apart, and nothing without a key', async () => {
    const { add, addItem } = setup();
    await add('a', KEY);
    await add('a', KEY);
    await add('b', KEY);
    await add('a', null);
    await add('a');
    const [first, same, other, ...keyless] = addItem.mock.calls.map((args) => args[3]);
    expect(first).toEqual({
      clientRequestId: KEY,
      clientRequestHash: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
    });
    expect(same).toEqual(first);
    expect(other?.clientRequestHash).not.toBe(first?.clientRequestHash);
    expect(keyless).toEqual([undefined, undefined]);
  });

  it('answers 409 when the key has added another text', async () => {
    const { add, addItem } = setup();
    addItem.mockResolvedValue({ status: 'key_reused' });
    await expect(add('b', KEY)).rejects.toMatchObject({
      status: 409,
      response: { code: 'task.checklist_client_request_id_reused' },
    });
  });
});
