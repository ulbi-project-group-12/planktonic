import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authWebProviders } from '../api/generated/api';
import { getSignInProviders as get, resetSignInProvidersCache as reset } from './sign-in-providers';
vi.mock('../api/generated/api', () => ({ authWebProviders: vi.fn() }));
const api = vi.mocked(authWebProviders);
const A = 'https://app.example.com';
const cfg = { google: true, apple: true, appleWebRedirectUri: `${A}/login` };
describe('sign-in-providers (UL-749)', () => {
  beforeEach(() => {
    reset();
    api.mockReset().mockResolvedValue(cfg);
    vi.stubEnv('API_INTERNAL_URL', 'http://internal:3001');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  it('caches raw config 60 s on internal origin per request origin', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    expect(await get(A)).toEqual({ google: true, apple: true });
    expect(await get('https://www.example.com')).toEqual({ google: true, apple: false });
    expect(api).toHaveBeenCalledTimes(1);
    expect(api.mock.calls[0]?.[0]?.serverOrigin).toBe('http://internal:3001');
    expect(api.mock.calls[0]?.[0]?.cache).toBe('no-store');
    expect(api.mock.calls[0]?.[0]?.timeoutMs).toBe(3_000);
    now.mockReturnValue(1_060_001);
    await get(A);
    expect(api).toHaveBeenCalledTimes(2);
    now.mockRestore();
  });
  it.each([null, 'bad'])('turns off only Apple on return URI %j', async (u) => {
    api.mockResolvedValue({ ...cfg, appleWebRedirectUri: u });
    expect(await get(A)).toEqual({ google: true, apple: false });
    reset();
    api.mockResolvedValue({ google: false, apple: false, appleWebRedirectUri: null });
    expect(await get(A)).toEqual({ google: false, apple: false });
  });
  it('uses API_PORT fallback and fails closed uncached on errors', async () => {
    vi.stubEnv('API_INTERNAL_URL', '');
    vi.stubEnv('API_PORT', '3101');
    await get(A);
    expect(api.mock.calls[0]?.[0]?.serverOrigin).toBe('http://127.0.0.1:3101');
    reset();
    api.mockRejectedValueOnce(new Error('net'));
    expect(await get(A)).toEqual({ google: false, apple: false });
    api.mockResolvedValueOnce({ google: 'x' } as never);
    expect(await get(A)).toEqual({ google: false, apple: false });
    expect(await get(A)).toEqual({ google: true, apple: true });
  });
});
