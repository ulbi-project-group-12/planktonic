import { describe, expect, it } from 'vitest';
import { dueAtToLocalInput, localInputToDueAt } from './due-input';

describe('deadline input conversion', () => {
  it('round-trips a picked local time through the stored UTC instant', () => {
    const dueAt = localInputToDueAt('2026-12-20T18:30');
    expect(dueAt).toBe(new Date(2026, 11, 20, 18, 30).toISOString());
    expect(dueAtToLocalInput(dueAt ?? null)).toBe('2026-12-20T18:30');
  });

  it('shows no deadline as an empty field and ignores an incomplete value', () => {
    expect(dueAtToLocalInput(null)).toBe('');
    expect(localInputToDueAt('')).toBeUndefined();
    expect(localInputToDueAt('2026-12-20')).toBeUndefined();
  });
});
