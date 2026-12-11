import { describe, expect, it } from 'vitest';
import { observesDaylightSaving } from './time-zones';

describe('observesDaylightSaving', () => {
  it('is true for zones that move their clocks, in either hemisphere', () => {
    expect(observesDaylightSaving('Europe/Berlin', 2026)).toBe(true);
    expect(observesDaylightSaving('America/New_York', 2026)).toBe(true);
    expect(observesDaylightSaving('Australia/Sydney', 2026)).toBe(true);
  });

  it('is false for zones with one offset all year and for an unknown zone', () => {
    expect(observesDaylightSaving('UTC', 2026)).toBe(false);
    expect(observesDaylightSaving('Europe/Moscow', 2026)).toBe(false);
    expect(observesDaylightSaving('Asia/Tokyo', 2026)).toBe(false);
    expect(observesDaylightSaving('Not/A_Zone', 2026)).toBe(false);
  });
});
