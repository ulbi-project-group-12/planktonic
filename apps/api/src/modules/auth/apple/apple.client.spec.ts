import { decodeJwt, decodeProtectedHeader, exportPKCS8, generateKeyPair } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { AppleAuthClient } from './apple.client.js';

let pem: string;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256', { extractable: true });
  pem = await exportPKCS8(pair.privateKey);
});

class TestClient extends AppleAuthClient {
  readonly calls: { url: string; form: Record<string, string> }[] = [];
  constructor(
    values: Record<string, string>,
    private readonly answer: () => Response,
  ) {
    super({ get: (key: string) => values[key] } as never);
  }
  protected override post(url: string, form: URLSearchParams): Promise<Response> {
    this.calls.push({ url, form: Object.fromEntries(form) });
    return Promise.resolve(this.answer());
  }
}

function client(answer: () => Response = () => Response.json({ refresh_token: 'r1' })) {
  return new TestClient(
    {
      APPLE_SIGNIN_TEAM_ID: 'TEAM123456',
      APPLE_SIGNIN_KEY_ID: 'KEY1234567',
      // As a secret store keeps it: one line with `\n` escapes.
      APPLE_SIGNIN_PRIVATE_KEY: pem.replaceAll('\n', '\\n'),
    },
    answer,
  );
}

describe('AppleAuthClient', () => {
  it('signs a short client secret for the client id', async () => {
    const secret = await client().clientSecret('app.ios', 1_700_000_000_000);

    expect(decodeProtectedHeader(secret)).toMatchObject({ alg: 'ES256', kid: 'KEY1234567' });
    expect(decodeJwt(secret)).toEqual({
      iss: 'TEAM123456',
      sub: 'app.ios',
      aud: 'https://appleid.apple.com',
      iat: 1_700_000_000,
      exp: 1_700_000_300,
    });
  });

  it('exchanges a native code without a redirect and a web code with one', async () => {
    const apple = client();

    expect(await apple.exchangeCode('code-1', 'app.ios', null)).toBe('r1');
    expect(await apple.exchangeCode('code-2', 'app.web', 'https://app.example.com/login')).toBe(
      'r1',
    );

    expect(apple.calls[0]?.url).toBe('https://appleid.apple.com/auth/token');
    expect(apple.calls[0]?.form).toMatchObject({
      client_id: 'app.ios',
      code: 'code-1',
      grant_type: 'authorization_code',
    });
    expect(apple.calls[0]?.form).not.toHaveProperty('redirect_uri');
    expect(apple.calls[1]?.form.redirect_uri).toBe('https://app.example.com/login');
  });

  it('answers null when Apple refuses the code or sends no refresh token', async () => {
    expect(
      await client(() => Response.json({ error: 'invalid_grant' }, { status: 400 })).exchangeCode(
        'c',
        'app.ios',
        null,
      ),
    ).toBeNull();
    expect(
      await client(() => Response.json({ access_token: 'a' })).exchangeCode('c', 'app.ios', null),
    ).toBeNull();
  });

  it('revokes a refresh token', async () => {
    const apple = client(() => new Response(null, { status: 200 }));

    expect(await apple.revoke('r1', 'app.web')).toBe('revoked');
    expect(apple.calls[0]?.url).toBe('https://appleid.apple.com/auth/revoke');
    expect(apple.calls[0]?.form).toMatchObject({
      client_id: 'app.web',
      token: 'r1',
      token_type_hint: 'refresh_token',
    });
    expect(await client(() => new Response(null, { status: 400 })).revoke('r1', 'app.web')).toBe(
      'failed',
    );
  });
});
