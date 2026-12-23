import { describe, expect, it } from 'vitest';
import { firstUuidV7At } from './admin-overview.repository.js';

describe('firstUuidV7At', () => {
  it('puts the time in the first 48 bits, so it sorts below every id of that moment', () => {
    const moment = new Date('2026-12-21T12:00:00.000Z');
    const bound = firstUuidV7At(moment);

    expect(bound).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7000-8000-000000000000$/);
    expect(Number.parseInt(bound.replaceAll('-', '').slice(0, 12), 16)).toBe(moment.getTime());
    expect(bound < firstUuidV7At(new Date(moment.getTime() + 1))).toBe(true);
  });
});
