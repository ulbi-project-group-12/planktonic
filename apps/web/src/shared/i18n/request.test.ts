import { beforeEach, describe, expect, it, vi } from 'vitest';
import requestConfig from './request';

const request = vi.hoisted(() => ({
  cookie: undefined as string | undefined,
  profile: undefined as string | undefined,
  timeZone: undefined as string | undefined,
  acceptLanguage: undefined as string | undefined,
}));

// Outside the react-server build next-intl/server is a stub; the factory itself is what we test.
vi.mock('next-intl/server', () => ({ getRequestConfig: (factory: unknown) => factory }));

vi.mock('next/headers', () => ({
  cookies: () =>
    Promise.resolve({
      get: (name: string) => {
        const values: Record<string, string | undefined> = {
          locale: request.cookie,
          profile_locale: request.profile,
          time_zone: request.timeZone,
        };
        const value = values[name];
        return value === undefined ? undefined : { value };
      },
    }),
  headers: () =>
    Promise.resolve(
      new Headers(
        request.acceptLanguage === undefined ? {} : { 'accept-language': request.acceptLanguage },
      ),
    ),
}));

async function config() {
  // The config ignores its params: the locale comes from the request, not the URL.
  return requestConfig({} as Parameters<typeof requestConfig>[0]);
}

describe('request config', () => {
  beforeEach(() => {
    request.cookie = undefined;
    request.profile = undefined;
    request.timeZone = undefined;
    request.acceptLanguage = undefined;
  });

  it('is English for an English browser, with the English catalogs', async () => {
    request.acceptLanguage = 'en-US,en;q=0.9';
    const result = await config();
    expect(result.locale).toBe('en');
    expect(result.messages).toMatchObject({ landing: { footer: { logIn: 'Log in' } } });
  });

  it('is Russian for a Russian browser', async () => {
    request.acceptLanguage = 'ru-RU,ru;q=0.9';
    const result = await config();
    expect(result.locale).toBe('ru');
    expect(result.messages).toMatchObject({ landing: { footer: { logIn: 'Войти' } } });
  });

  it('follows the switcher cookie over the browser', async () => {
    request.acceptLanguage = 'en-US';
    request.cookie = 'ru';
    expect((await config()).locale).toBe('ru');
  });

  it('puts the signed-in user’s saved language first (UL-451)', async () => {
    request.acceptLanguage = 'ru-RU';
    request.cookie = 'ru';
    request.profile = 'en';
    expect((await config()).locale).toBe('en');
  });

  it('ignores a saved language it does not know', async () => {
    request.cookie = 'ru';
    request.profile = 'de';
    expect((await config()).locale).toBe('ru');
  });

  it('defaults to English', async () => {
    expect((await config()).locale).toBe('en');
  });

  it('formats in the zone the device saved (UL-871)', async () => {
    request.timeZone = 'Asia/Tokyo';
    expect((await config()).timeZone).toBe('Asia/Tokyo');
  });

  // Never undefined: next-intl would then take the zone of the server's machine.
  it.each([undefined, '', 'Mars/Olympus', 'A'.repeat(4000)])(
    'formats in UTC when the saved zone is %j',
    async (value) => {
      request.timeZone = value;
      expect((await config()).timeZone).toBe('UTC');
    },
  );
});
