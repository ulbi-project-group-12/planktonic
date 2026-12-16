import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PENDING_SETUP_TTL_MS,
  pendingSetupExpired,
  pendingSetupExpiredBefore,
} from './two-factor-setup-policy.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('pending two-factor setup expiry', () => {
  it('accepts the draft inside fifteen minutes and expires it after them', () => {
    vi.useFakeTimers();
    const startedAt = new Date('2026-12-16T12:00:00.000Z');
    vi.setSystemTime(startedAt);
    expect(pendingSetupExpired(startedAt)).toBe(false);

    vi.setSystemTime(new Date(startedAt.getTime() + PENDING_SETUP_TTL_MS - 1));
    expect(pendingSetupExpired(startedAt)).toBe(false);

    vi.setSystemTime(new Date(startedAt.getTime() + PENDING_SETUP_TTL_MS));
    expect(pendingSetupExpired(startedAt)).toBe(true);

    vi.setSystemTime(new Date(startedAt.getTime() + PENDING_SETUP_TTL_MS + 1000));
    expect(pendingSetupExpired(startedAt)).toBe(true);
  });

  it('treats a draft without a timestamp as a pre-migration expired one', () => {
    expect(pendingSetupExpired(null, new Date('2026-12-16T12:00:00.000Z'))).toBe(true);
  });

  it('uses the same fifteen-minute cutoff for the lazy database sweep', () => {
    const now = new Date('2026-12-16T12:00:00.000Z');
    expect(pendingSetupExpiredBefore(now)).toEqual(new Date('2026-12-16T11:45:00.000Z'));
  });
});
