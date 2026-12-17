import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { FcmClient, fcmErrorCode, GOOGLE_TOKEN_URL } from './fcm.client.js';
import type { PushPayload } from './push-provider.js';

const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
  type: 'pkcs8',
  format: 'pem',
});

const payload: PushPayload = {
  title: 'Ada',
  body: 'hello',
  threadId: 'channel-1',
  data: { type: 'message', channelId: 'channel-1', messageId: 'message-1' },
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function fcmError(status: number, rpcStatus: string, errorCode?: string) {
  return json(status, {
    error: {
      code: status,
      status: rpcStatus,
      details: errorCode
        ? [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode }]
        : [],
    },
  });
}

function href(url: string | URL | Request): string {
  if (typeof url === 'string') return url;
  return url instanceof URL ? url.href : url.url;
}

function setup(sendResponses: Response[], now = () => 1_000_000) {
  const fetchFn = vi.fn<typeof fetch>((url) => {
    if (href(url) === GOOGLE_TOKEN_URL) {
      return Promise.resolve(json(200, { access_token: 'oauth-token', expires_in: 3600 }));
    }
    const next = sendResponses.shift();
    if (!next) throw new Error('unexpected send');
    return Promise.resolve(next);
  });
  const client = new FcmClient(
    {
      projectId: 'demo-project',
      clientEmail: 'push@demo-project.iam.gserviceaccount.com',
      privateKey,
    },
    fetchFn,
    now,
  );
  return { client, fetchFn };
}

describe('FcmClient', () => {
  it('exchanges a service-account assertion once and sends the HTTP v1 message', async () => {
    const { client, fetchFn } = setup([json(200, { name: 'm/1' }), json(200, { name: 'm/2' })]);

    await expect(client.send('token-1', payload)).resolves.toBe('sent');
    await expect(client.send('token-2', payload)).resolves.toBe('sent');

    const tokenCalls = fetchFn.mock.calls.filter(([url]) => href(url) === GOOGLE_TOKEN_URL);
    expect(tokenCalls).toHaveLength(1);
    const [url, init] = fetchFn.mock.calls[1]!;
    expect(href(url)).toBe('https://fcm.googleapis.com/v1/projects/demo-project/messages:send');
    expect((init!.headers as Record<string, string>).authorization).toBe('Bearer oauth-token');
    expect(JSON.parse(init!.body as string)).toEqual({
      message: {
        token: 'token-1',
        notification: { title: 'Ada', body: 'hello' },
        data: payload.data,
        android: { priority: 'HIGH', notification: { tag: 'channel-1' } },
      },
    });
  });

  it('refreshes the access token when it is about to expire', async () => {
    let clock = 1_000_000;
    const { client, fetchFn } = setup([json(200, {}), json(200, {})], () => clock);
    await client.send('token', payload);
    clock += 56 * 60 * 1000;
    await client.send('token', payload);

    expect(fetchFn.mock.calls.filter(([url]) => href(url) === GOOGLE_TOKEN_URL)).toHaveLength(2);
  });

  it.each([
    ['404 UNREGISTERED', fcmError(404, 'NOT_FOUND', 'UNREGISTERED')],
    ['400 INVALID_ARGUMENT', fcmError(400, 'INVALID_ARGUMENT', 'INVALID_ARGUMENT')],
  ])('calls the token dead on %s', async (_name, response) => {
    const { client } = setup([response]);
    await expect(client.send('token', payload)).resolves.toBe('dead');
  });

  it.each([
    ['404 without UNREGISTERED', fcmError(404, 'NOT_FOUND')],
    ['403 SENDER_ID_MISMATCH', fcmError(403, 'PERMISSION_DENIED', 'SENDER_ID_MISMATCH')],
    ['429 QUOTA_EXCEEDED', fcmError(429, 'RESOURCE_EXHAUSTED', 'QUOTA_EXCEEDED')],
    ['503 UNAVAILABLE', fcmError(503, 'UNAVAILABLE', 'UNAVAILABLE')],
    ['400 THIRD_PARTY_AUTH_ERROR', fcmError(400, 'INVALID_ARGUMENT', 'THIRD_PARTY_AUTH_ERROR')],
    ['400 INVALID_ARGUMENT without an FcmError detail', fcmError(400, 'INVALID_ARGUMENT')],
    [
      '400 INVALID_ARGUMENT about the payload (BadRequest field violations)',
      json(400, {
        error: {
          code: 400,
          status: 'INVALID_ARGUMENT',
          details: [
            {
              '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError',
              errorCode: 'INVALID_ARGUMENT',
            },
            {
              '@type': 'type.googleapis.com/google.rpc.BadRequest',
              fieldViolations: [{ field: 'message.data[0].value' }],
            },
          ],
        },
      }),
    ],
  ])('keeps the token on %s', async (_name, response) => {
    const { client } = setup([response]);
    await expect(client.send('token', payload)).resolves.toBe('failed');
  });

  it('shares one token exchange between concurrent sends on a cold cache', async () => {
    const { client, fetchFn } = setup([json(200, {}), json(200, {}), json(200, {})]);

    await Promise.all([
      client.send('a', payload),
      client.send('b', payload),
      client.send('c', payload),
    ]);
    expect(fetchFn.mock.calls.filter(([url]) => href(url) === GOOGLE_TOKEN_URL)).toHaveLength(1);
  });

  it('drops the cached access token after a 401', async () => {
    const { client, fetchFn } = setup([fcmError(401, 'UNAUTHENTICATED'), json(200, {})]);
    await expect(client.send('token', payload)).resolves.toBe('failed');
    await expect(client.send('token', payload)).resolves.toBe('sent');

    expect(fetchFn.mock.calls.filter(([url]) => href(url) === GOOGLE_TOKEN_URL)).toHaveLength(2);
  });

  it('fails without throwing when the network does', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockRejectedValue(new Error('ECONNRESET'));
    const client = new FcmClient(
      {
        projectId: 'demo-project',
        clientEmail: 'push@demo-project.iam.gserviceaccount.com',
        privateKey,
      },
      fetchFn,
    );
    await expect(client.send('token', payload)).resolves.toBe('failed');
  });
});

describe('fcmErrorCode', () => {
  it('prefers the FcmError detail over the RPC status', () => {
    expect(
      fcmErrorCode({ error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }),
    ).toBe('UNREGISTERED');
    expect(fcmErrorCode({ error: { status: 'UNAVAILABLE' } })).toBe('UNAVAILABLE');
    expect(fcmErrorCode(null)).toBeUndefined();
  });
});
