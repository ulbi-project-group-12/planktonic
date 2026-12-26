import { describe, expect, it, vi } from 'vitest';
import type { OutboxRepository } from './outbox.repository.js';
import { OutboxOutsideTransactionError, OutboxService } from './outbox.service.js';

function setup() {
  const insert = vi.fn(() => Promise.resolve({ id: 'row-1' }));
  const insertMany = vi.fn(() => Promise.resolve());
  const service = new OutboxService({ insert, insertMany } as unknown as OutboxRepository);
  return { insert, insertMany, service };
}

const tx = {} as never;
const payload = { requestedBy: 'api-1', requestedAt: '2026-12-10T10:00:00.000Z' };

describe('OutboxService.add', () => {
  it('writes the validated payload through the transaction client', async () => {
    const { insert, service } = setup();
    await expect(service.add(tx, 'debug.ping', payload)).resolves.toEqual({ id: 'row-1' });
    expect(insert).toHaveBeenCalledWith(tx, { type: 'debug.ping', payload });
  });

  it('refuses the root client, so the row can never commit without the change', async () => {
    const { insert, service } = setup();
    const root = { $connect: () => Promise.resolve() } as never;
    await expect(service.add(root, 'debug.ping', payload)).rejects.toBeInstanceOf(
      OutboxOutsideTransactionError,
    );
    expect(insert).not.toHaveBeenCalled();
  });

  it('rejects a payload that does not match the event schema', async () => {
    const { insert, service } = setup();
    await expect(
      service.add(tx, 'debug.ping', { requestedBy: '', requestedAt: 'yesterday' }),
    ).rejects.toThrow();
    expect(insert).not.toHaveBeenCalled();
  });
});

describe('OutboxService.addMany (UL-767)', () => {
  it('writes every validated payload under its given id in one insert', async () => {
    const { insertMany, service } = setup();
    await service.addMany(tx, 'debug.ping', [
      { id: 'a', payload },
      { id: 'b', payload },
    ]);
    expect(insertMany).toHaveBeenCalledExactlyOnceWith(tx, [
      { id: 'a', type: 'debug.ping', payload },
      { id: 'b', type: 'debug.ping', payload },
    ]);
  });

  it('refuses the root client and a payload that does not match the event schema', async () => {
    const { insertMany, service } = setup();
    const root = { $connect: () => Promise.resolve() } as never;
    await expect(
      service.addMany(root, 'debug.ping', [{ id: 'a', payload }]),
    ).rejects.toBeInstanceOf(OutboxOutsideTransactionError);
    await expect(
      service.addMany(tx, 'debug.ping', [
        { id: 'a', payload },
        { id: 'b', payload: { requestedBy: '', requestedAt: 'yesterday' } },
      ]),
    ).rejects.toThrow();
    expect(insertMany).not.toHaveBeenCalled();
  });
});
