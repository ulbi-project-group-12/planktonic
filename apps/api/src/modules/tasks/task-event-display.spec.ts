import { describe, expect, it } from 'vitest';
import { taskEventDisplayValue } from './task-event-display.js';

describe('taskEventDisplayValue', () => {
  it('keeps a string, including an empty one', () => {
    expect(taskEventDisplayValue('Fix login')).toBe('Fix login');
    expect(taskEventDisplayValue('')).toBe('');
  });

  it('maps a missing value to null', () => {
    expect(taskEventDisplayValue(null)).toBeNull();
    expect(taskEventDisplayValue(undefined)).toBeNull();
  });

  it('prints numbers and booleans', () => {
    expect(taskEventDisplayValue(3)).toBe('3');
    expect(taskEventDisplayValue(false)).toBe('false');
  });

  it('takes the saved name of a snapshot instead of its id', () => {
    expect(taskEventDisplayValue({ id: 'u1', name: 'Ann' })).toBe('Ann');
    expect(taskEventDisplayValue({ columnId: 'c1', name: 'Review', category: 'REVIEW' })).toBe(
      'Review',
    );
    expect(taskEventDisplayValue({ display: 'In progress', name: 'ignored' })).toBe('In progress');
  });

  it('falls back to compact JSON for an unknown shape', () => {
    expect(taskEventDisplayValue({ id: 'u1' })).toBe('{"id":"u1"}');
    expect(taskEventDisplayValue(['a', 'b'])).toBe('["a","b"]');
  });

  it('shows the display string of the priority and deadline payload (UL-279)', () => {
    expect(taskEventDisplayValue({ from: 'MEDIUM', fromString: 'Medium' })).toBe('Medium');
    expect(taskEventDisplayValue({ to: 'HIGH', toString: 'High' })).toBe('High');
    expect(taskEventDisplayValue({ to: null, toString: null })).toBeNull();
  });
});
