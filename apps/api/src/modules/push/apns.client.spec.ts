import { generateKeyPairSync, verify } from 'node:crypto';
import {
  connect,
  createServer,
  type Http2Server,
  type IncomingHttpHeaders,
  type ServerHttp2Stream,
} from 'node:http2';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { ApnsClient } from './apns.client.js';
import type { PushPayload } from './push-provider.js';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });

const payload: PushPayload = {
  title: 'Ada',
  body: 'hello',
  threadId: 'channel-1',
  data: { type: 'message', channelId: 'channel-1', messageId: 'message-1' },
};

interface Received {
  headers: IncomingHttpHeaders;
  body: string;
}

const servers: Http2Server[] = [];
const clients: ApnsClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
});

/** A cleartext HTTP/2 server standing in for APNs, answering `answers` in order. */
async function fakeApns(answers: { status: number; reason?: string }[]) {
  const received: Received[] = [];
  const server = createServer();
  server.on('stream', (stream: ServerHttp2Stream, headers: IncomingHttpHeaders) => {
    let body = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      body += chunk;
    });
    stream.on('end', () => {
      received.push({ headers, body });
      const answer = answers.shift() ?? { status: 200 };
      stream.respond({ ':status': answer.status });
      stream.end(answer.reason ? JSON.stringify({ reason: answer.reason }) : undefined);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return { received, origin: `http://127.0.0.1:${String(port)}` };
}

function client(origin: string, now: () => number = Date.now) {
  const apns = new ApnsClient(
    {
      keyId: 'KEY1234567',
      teamId: 'TEAM123456',
      bundleId: 'app.example.ios',
      privateKey: pem,
      environment: 'sandbox',
    },
    () => connect(origin),
    now,
  );
  clients.push(apns);
  return apns;
}

function bearer(headers: IncomingHttpHeaders): string {
  return String(headers.authorization).replace(/^bearer /, '');
}

describe('ApnsClient', () => {
  it('posts an alert with the topic, push type and a provider token Apple can verify', async () => {
    const { received, origin } = await fakeApns([{ status: 200 }]);

    await expect(client(origin).send('abc123', payload)).resolves.toBe('sent');

    const [request] = received;
    expect(request!.headers[':path']).toBe('/3/device/abc123');
    expect(request!.headers['apns-topic']).toBe('app.example.ios');
    expect(request!.headers['apns-push-type']).toBe('alert');
    expect(JSON.parse(request!.body)).toEqual({
      ...payload.data,
      aps: { alert: { title: 'Ada', body: 'hello' }, sound: 'default', 'thread-id': 'channel-1' },
    });
    const [header, claims, signature] = bearer(request!.headers).split('.') as [
      string,
      string,
      string,
    ];
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toMatchObject({
      alg: 'ES256',
      kid: 'KEY1234567',
    });
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toMatchObject({
      iss: 'TEAM123456',
    });
    expect(
      verify(
        'sha256',
        Buffer.from(`${header}.${claims}`),
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        Buffer.from(signature, 'base64url'),
      ),
    ).toBe(true);
  });

  it('calls a token dead only on 410 Unregistered', async () => {
    const { origin } = await fakeApns([
      { status: 410, reason: 'Unregistered' },
      { status: 400, reason: 'BadDeviceToken' },
      { status: 429, reason: 'TooManyRequests' },
      { status: 503, reason: 'ServiceUnavailable' },
    ]);
    const apns = client(origin);

    await expect(apns.send('gone', payload)).resolves.toBe('dead');
    await expect(apns.send('bad', payload)).resolves.toBe('failed');
    await expect(apns.send('busy', payload)).resolves.toBe('failed');
    await expect(apns.send('down', payload)).resolves.toBe('failed');
  });

  it('reuses the provider token for 45 minutes, then signs a new one', async () => {
    const { received, origin } = await fakeApns([]);
    let clock = 1_700_000_000_000;
    const apns = client(origin, () => clock);

    await apns.send('a', payload);
    clock += 10 * 60 * 1000;
    await apns.send('b', payload);
    clock += 40 * 60 * 1000;
    await apns.send('c', payload);

    const tokens = received.map((request) => bearer(request.headers));
    expect(tokens[1]).toBe(tokens[0]);
    expect(tokens[2]).not.toBe(tokens[0]);
  });

  it('signs a new provider token after APNs rejects the current one', async () => {
    const { received, origin } = await fakeApns([
      { status: 403, reason: 'ExpiredProviderToken' },
      { status: 200 },
    ]);
    let clock = 1_700_000_000_000;
    const apns = client(origin, () => clock);

    await expect(apns.send('a', payload)).resolves.toBe('failed');
    clock += 1000;
    await expect(apns.send('a', payload)).resolves.toBe('sent');

    expect(bearer(received[1]!.headers)).not.toBe(bearer(received[0]!.headers));
  });

  it('keeps the provider token on InvalidProviderToken: re-signing would not fix a wrong key', async () => {
    const { received, origin } = await fakeApns([
      { status: 403, reason: 'InvalidProviderToken' },
      { status: 403, reason: 'InvalidProviderToken' },
    ]);
    const apns = client(origin);

    await apns.send('a', payload);
    await apns.send('a', payload);
    expect(bearer(received[1]!.headers)).toBe(bearer(received[0]!.headers));
  });

  it('sends nothing after close (shutdown)', async () => {
    const { received, origin } = await fakeApns([]);
    const apns = client(origin);
    await apns.close();

    await expect(apns.send('a', payload)).resolves.toBe('failed');
    expect(received).toEqual([]);
  });

  it('fails without throwing when the connection cannot be made', async () => {
    const apns = client('http://127.0.0.1:1');
    await expect(apns.send('a', payload)).resolves.toBe('failed');
  });
});
