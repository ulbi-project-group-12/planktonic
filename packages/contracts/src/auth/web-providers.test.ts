import { describe, expect, it } from 'vitest';
import { WebSignInProvidersResponseSchema } from './web-providers.js';
const ok = (v: unknown) => WebSignInProvidersResponseSchema.safeParse(v).success;
describe('WebSignInProvidersResponseSchema', () => {
  it('validates booleans and nullable return URL', () => {
    expect(ok({ google: true, apple: false, appleWebRedirectUri: 'https://a.example' })).toBe(true);
    expect(ok({ google: false, apple: false, appleWebRedirectUri: null })).toBe(true);
    expect(ok({ google: 'x', apple: false, appleWebRedirectUri: null })).toBe(false);
    expect(ok({ google: true, apple: true })).toBe(false);
    expect(ok({ google: true, apple: false, appleWebRedirectUri: '' })).toBe(false);
  });
});
