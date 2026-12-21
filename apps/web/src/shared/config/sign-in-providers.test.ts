import { describe, expect, it } from 'vitest';
import { readSignInProviders } from './sign-in-providers';

describe('readSignInProviders', () => {
  it('tells offered from not configured and from unknown', () => {
    expect(
      readSignInProviders({ GOOGLE_OAUTH_WEB_CLIENT_ID: 'id', APPLE_SIGNIN_SERVICES_ID: '  ' }),
    ).toEqual({ google: true, apple: false });
    expect(readSignInProviders({})).toEqual({ google: undefined, apple: undefined });
  });
});
