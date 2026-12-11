import { afterEach, describe, expect, it } from 'vitest';
import { dueAtToLocalInput, localInputToDueAt } from './due-input';

describe('deadline input conversion', () => {
  const zone = process.env.TZ;
  afterEach(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });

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

  it('refuses a time skipped by the switch to summer time instead of shifting it', () => {
    process.env.TZ = 'America/New_York';
    expect(localInputToDueAt('2027-03-14T02:30')).toBeUndefined();
    expect(localInputToDueAt('2027-03-14T01:30')).toBe('2027-03-14T06:30:00.000Z');
    expect(localInputToDueAt('2027-03-14T03:30')).toBe('2027-03-14T07:30:00.000Z');
  });
});
