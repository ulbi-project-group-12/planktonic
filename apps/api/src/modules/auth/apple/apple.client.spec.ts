import { decodeJwt, decodeProtectedHeader, exportPKCS8, generateKeyPair, UnsecuredJWT } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { AppleAuthClient } from './apple.client.js';

let pem: string;
const ID_TOKEN = new UnsecuredJWT({}).setSubject('001234.abc.0001').encode();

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

function client(
  answer: () => Response = () => Response.json({ refresh_token: 'r1', id_token: ID_TOKEN }),
) {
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
    const exchanged = { kind: 'exchanged', refreshToken: 'r1', sub: '001234.abc.0001' };

    expect(await apple.exchangeCode('code-1', 'app.ios', null)).toEqual(exchanged);
    expect(await apple.exchangeCode('code-2', 'app.web', 'https://app.example.com/login')).toEqual(
      exchanged,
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

  it('tells a refused code apart from Apple or our credentials failing', async () => {
    const exchange = (answer: () => Response) => client(answer).exchangeCode('c', 'app.ios', null);

    expect(
      await exchange(() => Response.json({ error: 'invalid_grant' }, { status: 400 })),
    ).toEqual({ kind: 'rejected' });
    expect(
      await exchange(() => Response.json({ error: 'invalid_client' }, { status: 400 })),
    ).toEqual({ kind: 'unavailable', reason: 'invalid_client' });
    expect(await exchange(() => new Response('oops', { status: 502 }))).toEqual({
      kind: 'unavailable',
      reason: 'HTTP 502',
    });
    expect(await exchange(() => Response.json({ refresh_token: 'r1' }))).toMatchObject({
      kind: 'unavailable',
    });
    expect(
      await exchange(() => {
        throw new TypeError('fetch failed');
      }),
    ).toEqual({ kind: 'unavailable', reason: 'TypeError' });
  });

  it('refuses to start with a key that does not import', async () => {
    const broken = new TestClient(
      {
        APPLE_SIGNIN_TEAM_ID: 'TEAM123456',
        APPLE_SIGNIN_KEY_ID: 'KEY1234567',
        APPLE_SIGNIN_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\\nAAAA\\n-----END PRIVATE KEY-----',
      },
      () => Response.json({}),
    );
    await expect(broken.onModuleInit()).rejects.toThrow('APPLE_SIGNIN_PRIVATE_KEY');
    await expect(client().onModuleInit()).resolves.toBeUndefined();
    await expect(
      new TestClient({}, () => Response.json({})).onModuleInit(),
    ).resolves.toBeUndefined();
  });

  it('starts when the key is an empty string, as compose passes an unset one', async () => {
    await expect(
      new TestClient({ APPLE_SIGNIN_PRIVATE_KEY: '' }, () => Response.json({})).onModuleInit(),
    ).resolves.toBeUndefined();
    await expect(
      new TestClient({ APPLE_SIGNIN_PRIVATE_KEY: '  ' }, () => Response.json({})).onModuleInit(),
    ).resolves.toBeUndefined();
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
