import { describe, expect, it } from 'vitest';
import {
  PasskeyLoginRequestSchema,
  PasskeyReauthenticationSchema,
  PasskeyRegisterRequestSchema,
} from './passkey.js';

const credential = {
  id: 'AAEC',
  rawId: 'AAEC',
  type: 'public-key',
  response: { clientDataJSON: 'e30', attestationObject: 'oA', transports: ['internal'] },
  clientExtensionResults: {},
};

describe('passkey contracts', () => {
  it('takes a registration with an optional trimmed name', () => {
    expect(PasskeyRegisterRequestSchema.parse({ credential, name: '  MacBook  ' }).name).toBe(
      'MacBook',
    );
    expect(PasskeyRegisterRequestSchema.safeParse({ credential, name: ' ' }).success).toBe(false);
    expect(PasskeyRegisterRequestSchema.safeParse({ credential, extra: 1 }).success).toBe(false);
  });

  it('refuses binary fields that are not base64url', () => {
    const padded = { ...credential, response: { ...credential.response, clientDataJSON: 'e30=' } };
    expect(PasskeyRegisterRequestSchema.safeParse({ credential: padded }).success).toBe(false);
  });

  it('takes an assertion with or without a user handle', () => {
    const assertion = {
      id: 'AAEC',
      rawId: 'AAEC',
      type: 'public-key',
      response: { clientDataJSON: 'e30', authenticatorData: 'AA', signature: 'MEQ' },
    };
    expect(PasskeyLoginRequestSchema.safeParse({ credential: assertion }).success).toBe(true);
    expect(
      PasskeyLoginRequestSchema.safeParse({
        credential: { ...assertion, response: { ...assertion.response, userHandle: 'AQ' } },
      }).success,
    ).toBe(true);
  });

  it('re-authenticates with a password, a code, both or nothing', () => {
    expect(PasskeyReauthenticationSchema.parse({})).toEqual({});
    expect(PasskeyReauthenticationSchema.parse({ password: 'x', code: '123456' })).toEqual({
      password: 'x',
      code: '123456',
    });
    expect(PasskeyReauthenticationSchema.safeParse({ code: '12' }).success).toBe(false);
  });
});
