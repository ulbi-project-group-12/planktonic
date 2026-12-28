import { describe, expect, it } from 'vitest';
import { mockPositionBetween } from './board';

describe('mockPositionBetween', () => {
  it.each([
    ['a1', 'a2'],
    ['a1', 'a1V'],
    ['Zz', 'a0V'],
    [undefined, 'a1'],
    [undefined, '01'],
    ['zz', undefined],
    [undefined, undefined],
  ])('gives a key between %s and %s, however often it is asked', (low, high) => {
    let toLow = mockPositionBetween(low, high);
    let toHigh = toLow;
    expect(toLow > (low ?? '')).toBe(true);
    for (let turn = 0; turn < 20; turn += 1) {
      toLow = mockPositionBetween(low, toLow);
      toHigh = mockPositionBetween(toHigh, high);
      for (const key of [toLow, toHigh]) {
        expect(key > (low ?? '')).toBe(true);
        if (high !== undefined) expect(key < high).toBe(true);
      }
    }
    expect(toLow < toHigh).toBe(true);
  });
});
