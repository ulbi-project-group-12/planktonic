import { describe, expect, it, vi } from 'vitest';
import type { WorkHoursRepository } from './work-hours.repository.js';
import { toWorkHours, WorkHoursService } from './work-hours.service.js';

const userId = '019a8f00-0000-7000-8000-000000000004';

function setup(stored: unknown = null) {
  const get = vi.fn<WorkHoursRepository['get']>().mockResolvedValue(stored);
  const set = vi.fn<WorkHoursRepository['set']>().mockResolvedValue();
  const service = new WorkHoursService({ get, set } as unknown as WorkHoursRepository);
  return { service, get, set };
}

describe('WorkHoursService', () => {
  it('reads "not set" as null', async () => {
    await expect(setup(null).service.get(userId)).resolves.toEqual({ workHours: null });
  });

  it('reads the stored hours', async () => {
    const stored = { days: [5, 1], start: '09:00', end: '18:00' };
    await expect(setup(stored).service.get(userId)).resolves.toEqual({
      workHours: { days: [1, 5], start: '09:00', end: '18:00' },
    });
  });

  it('stores the hours with the days sorted', async () => {
    const { service, set } = setup();
    await expect(
      service.set(userId, { workHours: { days: [3, 1, 2], start: '10:00', end: '19:00' } }),
    ).resolves.toEqual({ workHours: { days: [1, 2, 3], start: '10:00', end: '19:00' } });
    expect(set).toHaveBeenCalledExactlyOnceWith(userId, {
      days: [1, 2, 3],
      start: '10:00',
      end: '19:00',
    });
  });

  it('clears the hours', async () => {
    const { service, set } = setup();
    await expect(service.set(userId, { workHours: null })).resolves.toEqual({ workHours: null });
    expect(set).toHaveBeenCalledExactlyOnceWith(userId, null);
  });
});

describe('toWorkHours', () => {
  it('reads a stored value the contract refuses as "not set"', () => {
    expect(toWorkHours({ days: [], start: '09:00', end: '18:00' })).toBeNull();
    expect(toWorkHours('09-18')).toBeNull();
    expect(toWorkHours(undefined)).toBeNull();
  });
});
