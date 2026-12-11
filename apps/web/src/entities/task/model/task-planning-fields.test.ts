import { describe, expect, it } from 'vitest';
import { taskDueAtField } from './task-fields';

describe('taskDueAtField (UL-279)', () => {
  const equals = taskDueAtField.equals ?? Object.is;

  it('treats two spellings of one instant as the same deadline', () => {
    expect(equals('2026-12-20T18:00:00+03:00', '2026-12-20T15:00:00.000Z')).toBe(true);
    expect(equals('2026-12-20T15:00:00.000Z', '2026-12-20T15:01:00.000Z')).toBe(false);
  });

  it('compares a cleared deadline only with another cleared one', () => {
    expect(equals(null, null)).toBe(true);
    expect(equals(null, '2026-12-20T15:00:00.000Z')).toBe(false);
  });
});
