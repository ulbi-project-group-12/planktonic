import { describe, expect, it } from 'vitest';
import { periodOf } from './workspaces-view';

describe('periodOf', () => {
  it('turns the local fields into instants', () => {
    expect(periodOf('2026-01-01T00:00', '')).toEqual({
      createdFrom: new Date('2026-01-01T00:00').toISOString(),
      createdTo: undefined,
    });
  });

  it.each([
    ['a year the api cannot read', '12026-01-01T00:00', ''],
    ['the same at the end', '', '12026-01-01T00:00'],
    ['an end before the start', '2026-02-01T00:00', '2026-01-01T00:00'],
  ])('refuses %s', (_, from, to) => {
    expect(periodOf(from, to)).toBeNull();
  });
});
