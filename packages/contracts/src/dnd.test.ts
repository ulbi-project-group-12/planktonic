import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DND_MAX_DURATION_MS, DndStatusResponseSchema, SetDndRequestSchema } from './dnd.js';
import { toValidationIssue } from './validation-issue.js';

const NOW = new Date('2026-12-10T12:00:00.000Z');

function issues(value: unknown) {
  const result = SetDndRequestSchema.safeParse(value, { reportInput: true });
  if (result.success) throw new Error('expected a validation failure');
  return result.error.issues.map((issue) => toValidationIssue(issue));
}

describe('SetDndRequestSchema', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('takes the presets without a time', () => {
    expect(SetDndRequestSchema.parse({ preset: 'hour' })).toEqual({ preset: 'hour' });
    expect(SetDndRequestSchema.parse({ preset: 'morning' })).toEqual({ preset: 'morning' });
  });

  it('takes a future moment with any offset', () => {
    expect(
      SetDndRequestSchema.parse({ preset: 'until', until: '2026-12-10T18:00:00+03:00' }),
    ).toEqual({ preset: 'until', until: '2026-12-10T18:00:00+03:00' });
  });

  it('takes exactly the longest period', () => {
    const until = new Date(NOW.getTime() + DND_MAX_DURATION_MS).toISOString();
    expect(SetDndRequestSchema.safeParse({ preset: 'until', until }).success).toBe(true);
  });

  it('requires the time with "until" and refuses it with the presets', () => {
    expect(issues({ preset: 'until' })).toEqual([
      expect.objectContaining({ path: 'until', code: 'validation.required' }),
    ]);
    expect(issues({ preset: 'hour', until: '2026-12-10T13:00:00Z' })).toEqual([
      expect.objectContaining({ path: 'until', code: 'dnd.until_not_allowed' }),
    ]);
  });

  it('refuses a moment now or in the past', () => {
    expect(issues({ preset: 'until', until: NOW.toISOString() })).toEqual([
      expect.objectContaining({ path: 'until', code: 'dnd.until_in_past' }),
    ]);
  });

  it('refuses a moment past the limit', () => {
    const until = new Date(NOW.getTime() + DND_MAX_DURATION_MS + 1).toISOString();
    expect(issues({ preset: 'until', until })).toEqual([
      expect.objectContaining({ path: 'until', code: 'dnd.until_too_far' }),
    ]);
  });

  it('refuses a time without an offset and an unknown preset', () => {
    expect(issues({ preset: 'until', until: '2026-12-10T18:00:00' })).toEqual([
      expect.objectContaining({ path: 'until', code: 'validation.invalid_format' }),
    ]);
    expect(issues({ preset: 'week' })).toEqual([
      expect.objectContaining({ path: 'preset', code: 'validation.invalid_value' }),
    ]);
  });
});

describe('DndStatusResponseSchema', () => {
  it('is a UTC moment or null', () => {
    expect(DndStatusResponseSchema.parse({ until: null })).toEqual({ until: null });
    expect(DndStatusResponseSchema.parse({ until: '2026-12-11T06:00:00.000Z' })).toEqual({
      until: '2026-12-11T06:00:00.000Z',
    });
  });
});
