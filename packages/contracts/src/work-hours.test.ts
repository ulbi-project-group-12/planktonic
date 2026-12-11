import { describe, expect, it } from 'vitest';
import { toValidationIssue } from './validation-issue.js';
import { wallTimeMinutes, WorkHoursRequestSchema, WorkHoursSchema } from './work-hours.js';

function issues(value: unknown) {
  const result = WorkHoursSchema.safeParse(value, { reportInput: true });
  if (result.success) throw new Error('expected a validation failure');
  return result.error.issues.map((issue) => toValidationIssue(issue));
}

describe('WorkHoursSchema', () => {
  it('takes weekdays 9–18', () => {
    const value = { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' };
    expect(WorkHoursSchema.parse(value)).toEqual(value);
  });

  it('takes the whole day bounds', () => {
    expect(WorkHoursSchema.safeParse({ days: [7], start: '00:00', end: '23:59' }).success).toBe(
      true,
    );
  });

  it('refuses an end not after the start', () => {
    expect(issues({ days: [1], start: '18:00', end: '09:00' })).toEqual([
      expect.objectContaining({ path: 'end', code: 'work_hours.end_before_start' }),
    ]);
    expect(issues({ days: [1], start: '09:00', end: '09:00' })).toEqual([
      expect.objectContaining({ path: 'end', code: 'work_hours.end_before_start' }),
    ]);
  });

  it('refuses repeated, empty and unknown days', () => {
    expect(issues({ days: [2, 2], start: '09:00', end: '18:00' })).toEqual([
      expect.objectContaining({ path: 'days', code: 'work_hours.days_repeated' }),
    ]);
    expect(issues({ days: [], start: '09:00', end: '18:00' })).toEqual([
      expect.objectContaining({ path: 'days', code: 'validation.too_few_items' }),
    ]);
    expect(issues({ days: [0], start: '09:00', end: '18:00' })).toEqual([
      expect.objectContaining({ path: 'days.0', code: 'validation.too_small' }),
    ]);
  });

  it('refuses a time that is not HH:mm', () => {
    for (const start of ['9:00', '24:00', '09:60', '09:00:00']) {
      expect(WorkHoursSchema.safeParse({ days: [1], start, end: '23:00' }).success).toBe(false);
    }
  });
});

describe('WorkHoursRequestSchema', () => {
  it('takes null to clear the hours', () => {
    expect(WorkHoursRequestSchema.parse({ workHours: null })).toEqual({ workHours: null });
  });
});

describe('wallTimeMinutes', () => {
  it('counts minutes since midnight', () => {
    expect(wallTimeMinutes('00:00')).toBe(0);
    expect(wallTimeMinutes('09:30')).toBe(570);
    expect(wallTimeMinutes('23:59')).toBe(1439);
  });
});
