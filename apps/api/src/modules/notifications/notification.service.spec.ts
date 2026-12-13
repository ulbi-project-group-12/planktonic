import { describe, expect, it, vi } from 'vitest';
import { NotificationService, type NotifyInput } from './notification.service.js';
import type { NotificationsRepository } from './notifications.repository.js';

const ANN = '0193b3a0-7c1e-7000-8000-0000000000a1';
const BOB = '0193b3a0-7c1e-7000-8000-0000000000b2';
const WORKSPACE = '0193b3a0-7c1e-7000-8000-000000000010';
const MESSAGE = '0193b3a0-7c1e-7000-8000-000000000020';

function setup(inserted: boolean[] = [true]) {
  const insertUnlessDuplicate = vi.fn();
  for (const value of inserted) insertUnlessDuplicate.mockResolvedValueOnce(value);
  const repository = { insertUnlessDuplicate } as unknown as NotificationsRepository;
  return { service: new NotificationService(repository), insertUnlessDuplicate };
}

const input: NotifyInput = {
  userId: BOB,
  actorId: ANN,
  workspaceId: WORKSPACE,
  type: 'mention',
  entityType: 'MESSAGE',
  entityId: MESSAGE,
  payload: { messageId: MESSAGE },
  dedupeKey: `mention:${MESSAGE}`,
};

describe('NotificationService.notify (UL-341)', () => {
  it('inserts the row through the unique index and reports a repeat as a duplicate', async () => {
    const { service, insertUnlessDuplicate } = setup([true, false]);

    await expect(service.notify(input)).resolves.toBe('created');
    await expect(service.notify(input)).resolves.toBe('duplicate');

    expect(insertUnlessDuplicate).toHaveBeenCalledTimes(2);
    expect(insertUnlessDuplicate).toHaveBeenCalledWith({
      userId: BOB,
      workspaceId: WORKSPACE,
      actorId: ANN,
      type: 'mention',
      entityType: 'MESSAGE',
      entityId: MESSAGE,
      payload: { messageId: MESSAGE },
      dedupeKey: `mention:${MESSAGE}`,
      groupKey: null,
    });
  });

  it('never notifies the actor about their own action, whatever the letter case', async () => {
    const { service, insertUnlessDuplicate } = setup();

    await expect(service.notify({ ...input, userId: ANN.toUpperCase() })).resolves.toBe(
      'own_action',
    );
    expect(insertUnlessDuplicate).not.toHaveBeenCalled();
  });

  it('notifies anyone when there is no actor (the scheduler)', async () => {
    const { service } = setup();

    await expect(service.notify({ ...input, actorId: null })).resolves.toBe('created');
  });

  it('refuses a key with user-visible text or spaces', async () => {
    const { service, insertUnlessDuplicate } = setup();

    await expect(service.notify({ ...input, dedupeKey: 'mention: hello there' })).rejects.toThrow();
    expect(insertUnlessDuplicate).not.toHaveBeenCalled();
  });
});
