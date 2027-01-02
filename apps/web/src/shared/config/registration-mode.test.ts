import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authSignInOptions } from '../api/generated/api';
import {
  getRegistrationMode as get,
  resetRegistrationModeCache as reset,
} from './registration-mode';

vi.mock('../api/generated/api', () => ({ authSignInOptions: vi.fn() }));
const api = vi.mocked(authSignInOptions);

describe('getRegistrationMode (UL-962)', () => {
  beforeEach(() => {
    reset();
    api.mockReset().mockResolvedValue({ registration: 'closed' });
    vi.stubEnv('API_INTERNAL_URL', 'http://internal:3001');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('asks the internal api and keeps the answer for 15 s', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    expect(await get()).toBe('closed');
    expect(api).toHaveBeenCalledExactlyOnceWith({
      serverOrigin: 'http://internal:3001',
      timeoutMs: 3_000,
      cache: 'no-store',
    });
    api.mockResolvedValue({ registration: 'open' });
    now.mockReturnValue(1_014_999);
    expect(await get()).toBe('closed');
    now.mockReturnValue(1_015_000);
    expect(await get()).toBe('open');
  });

  it('does not know the mode when the api fails or answers something else, and asks again in 5 s', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    api.mockRejectedValueOnce(new Error('503'));
    expect(await get()).toBeUndefined();
    now.mockReturnValue(1_004_999);
    expect(await get()).toBeUndefined();
    now.mockReturnValue(1_005_000);
    expect(await get()).toBe('closed');

    reset();
    api.mockResolvedValueOnce({ registration: 'maybe' } as never);
    expect(await get()).toBeUndefined();
  });
});
