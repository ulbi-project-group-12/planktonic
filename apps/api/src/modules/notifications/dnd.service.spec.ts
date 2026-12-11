import { SetDndRequestSchema } from '@app/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { DndRepository } from './dnd.repository.js';
import { DndService } from './dnd.service.js';

const userId = '019a8f00-0000-7000-8000-000000000004';
const now = new Date('2026-12-10T12:00:00.000Z');

function setup(stored: Date | null = null) {
  const getUntil = vi.fn<DndRepository['getUntil']>().mockResolvedValue(stored);
  const setUntil = vi.fn<DndRepository['setUntil']>().mockResolvedValue();
  const service = new DndService({ getUntil, setUntil } as unknown as DndRepository);
  return { service, getUntil, setUntil };
}

describe('DndService', () => {
  it('reports the stored end while it lasts', async () => {
    const { service } = setup(new Date('2026-12-10T13:00:00.000Z'));
    await expect(service.get(userId, now)).resolves.toEqual({ until: '2026-12-10T13:00:00.000Z' });
  });

  it('reports an expired end as off', async () => {
    const { service } = setup(new Date('2026-12-10T11:00:00.000Z'));
    await expect(service.get(userId, now)).resolves.toEqual({ until: null });
  });

  it('stores one hour from now for "hour"', async () => {
    const { service, setUntil } = setup();
    await expect(service.set(userId, 'Europe/Moscow', { preset: 'hour' }, now)).resolves.toEqual({
      until: '2026-12-10T13:00:00.000Z',
    });
    expect(setUntil).toHaveBeenCalledExactlyOnceWith(userId, new Date('2026-12-10T13:00:00.000Z'));
  });

  it('stores the next 09:00 of the user zone for "morning"', async () => {
    const { service, setUntil } = setup();
    // 15:00 in Moscow -> 09:00 tomorrow there.
    await service.set(userId, 'Europe/Moscow', { preset: 'morning' }, now);
    expect(setUntil).toHaveBeenCalledExactlyOnceWith(userId, new Date('2026-12-11T06:00:00.000Z'));
  });

  it('stores the moment given for "until", normalized to UTC', async () => {
    vi.useFakeTimers({ now });
    const body = SetDndRequestSchema.parse({ preset: 'until', until: '2026-12-10T18:30:00+03:00' });
    vi.useRealTimers();
    const { service, setUntil } = setup();
    await expect(service.set(userId, 'Europe/Moscow', body, now)).resolves.toEqual({
      until: '2026-12-10T15:30:00.000Z',
    });
    expect(setUntil).toHaveBeenCalledExactlyOnceWith(userId, new Date('2026-12-10T15:30:00.000Z'));
  });

  it('switches off by clearing the end', async () => {
    const { service, setUntil } = setup(new Date('2026-12-10T13:00:00.000Z'));
    await expect(service.clear(userId)).resolves.toEqual({ until: null });
    expect(setUntil).toHaveBeenCalledExactlyOnceWith(userId, null);
  });
});
