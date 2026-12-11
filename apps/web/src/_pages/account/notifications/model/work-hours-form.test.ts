import { describe, expect, it } from 'vitest';
import { DEFAULT_WORK_HOURS, toForm, toggleDay, toRequest, validate } from './work-hours-form';

describe('work hours form', () => {
  it('starts from weekdays 9–18, switched off, when nothing is stored', () => {
    expect(toForm(null)).toEqual({ enabled: false, ...DEFAULT_WORK_HOURS });
  });

  it('shows stored hours switched on', () => {
    expect(toForm({ days: [6, 7], start: '10:00', end: '14:00' })).toEqual({
      enabled: true,
      days: [6, 7],
      start: '10:00',
      end: '14:00',
    });
  });

  it('sends null when switched off and sorted days when on', () => {
    expect(toRequest({ enabled: false, days: [1], start: '09:00', end: '18:00' })).toEqual({
      workHours: null,
    });
    expect(toRequest({ enabled: true, days: [5, 1], start: '09:00', end: '18:00' })).toEqual({
      workHours: { days: [1, 5], start: '09:00', end: '18:00' },
    });
  });

  it('checks days and the order of times only when switched on', () => {
    expect(validate({ enabled: true, days: [], start: '09:00', end: '18:00' })).toBe(
      'daysRequired',
    );
    expect(validate({ enabled: true, days: [1], start: '18:00', end: '09:00' })).toBe(
      'endBeforeStart',
    );
    expect(validate({ enabled: true, days: [1], start: '', end: '18:00' })).toBe('timeRequired');
    expect(validate({ enabled: true, days: [1], start: '09:00', end: '' })).toBe('timeRequired');
    expect(validate({ enabled: false, days: [], start: '18:00', end: '09:00' })).toBeNull();
    expect(validate({ enabled: true, days: [1], start: '09:00', end: '18:00' })).toBeNull();
  });

  it('toggles a day', () => {
    expect(toggleDay([1, 2], 2)).toEqual([1]);
    expect(toggleDay([1], 3)).toEqual([1, 3]);
  });
});
