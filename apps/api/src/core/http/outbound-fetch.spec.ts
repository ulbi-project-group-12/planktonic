import type { LookupAddress } from 'node:dns';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { type AddressInfo, createServer as createSocketServer, type Socket } from 'node:net';
import { inspect } from 'node:util';
import OpenAI from 'openai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseAllowedHosts, parseClosedAddresses } from './outbound-address.js';
import { outboundFetch, type OutboundFetchOptions } from './outbound-fetch.js';

const KEY = 'unit-test-key-ul950';
const NONE = parseClosedAddresses(undefined)!;
const servers: Server[] = [];
const closers: (() => void)[] = [];

afterEach(() => {
  for (const close of closers.splice(0)) close();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

async function serve(answer: (request: IncomingMessage, response: ServerResponse) => void) {
  const requests: IncomingMessage[] = [];
  const server = createServer((request, response) => {
    requests.push(request);
    answer(request, response);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const host = `127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return { url: `http://${host}/v1`, allowed: parseAllowedHosts(host)!, requests };
}

/** A server below HTTP: `answer` writes what it likes once a request has come. */
async function serveRaw(answer: (socket: Socket) => void) {
  const open = new Set<Socket>();
  const server = createSocketServer((socket) => {
    open.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => open.delete(socket));
    socket.once('data', () => {
      answer(socket);
    });
  });
  closers.push(() => {
    for (const socket of open) socket.destroy();
    server.close();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const host = `127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return { url: `http://${host}/v1`, allowed: parseAllowedHosts(host)!, open };
}

const fetchWith = (options: Partial<OutboundFetchOptions> = {}) =>
  outboundFetch({ apiKey: KEY, allowed: new Set(), closed: NONE, ...options });

/** A name server that answers each question with the next list. */
const dns = (...answers: string[][]) =>
  vi.fn<NonNullable<OutboundFetchOptions['lookup']>>((_name, _options, callback) => {
    const addresses = answers.shift() ?? [];
    callback(
      null,
      addresses.map((address): LookupAddress => ({
        address,
        family: address.includes(':') ? 6 : 4,
      })),
    );
  });

describe('outboundFetch: where it connects', () => {
  it.each([
    ['this machine', ['127.0.0.1']],
    ['a private network', ['10.0.0.5']],
    ['the metadata of a cloud', ['169.254.169.254']],
    ['a second address that is closed', ['8.8.8.8', '10.0.0.5']],
    ['IPv6 of this machine', ['::1']],
    ['IPv4 inside IPv6', ['::ffff:127.0.0.1']],
    ['no address', []],
  ])('refuses a name that resolves to %s', async (_what, addresses) => {
    const lookup = dns(addresses);

    await expect(fetchWith({ lookup })('https://api.example.com/v1')).rejects.toThrow(
      'address refused',
    );

    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('asks the name server again for every connection', async () => {
    const lookup = dns(['127.0.0.1'], ['10.0.0.5']);
    const send = fetchWith({ lookup });

    await expect(send('https://api.example.com/v1')).rejects.toThrow('address refused');
    await expect(send('https://api.example.com/v1')).rejects.toThrow('address refused');

    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it.each([
    'https://127.0.0.1/v1',
    'https://[::1]/v1',
    'https://168.63.129.16/v1',
    'https://metadata.goog/v1',
    'http://api.example.com/v1',
  ])('refuses %s without asking the name server', async (url) => {
    const lookup = dns(['8.8.8.8']);

    await expect(fetchWith({ lookup })(url)).rejects.toThrow('address refused');

    expect(lookup).not.toHaveBeenCalled();
  });

  it('refuses the addresses an operator closed, as a name and as a literal', async () => {
    const closed = parseClosedAddresses('8.8.8.0/24, 2606:4700::1111')!;
    const send = (address: string) => fetchWith({ closed, lookup: dns([address]) });

    await expect(send('8.8.8.8')('https://api.example.com')).rejects.toThrow('address refused');
    await expect(send('2606:4700::1111')('https://api.example.com')).rejects.toThrow(
      'address refused',
    );
    await expect(send('1.1.1.1')('https://8.8.8.8')).rejects.toThrow('address refused');
  });

  it('lets an allowed host through at its own port only', async () => {
    const { url, allowed, requests } = await serve((_request, response) => response.end('{}'));

    expect((await fetchWith({ allowed })(url)).status).toBe(200);
    await expect(fetchWith({ allowed })('http://127.0.0.1:1/v1')).rejects.toThrow(
      'address refused',
    );
    expect(requests).toHaveLength(1);
  });
});

describe('outboundFetch: what comes back', () => {
  it.each([301, 302, 307, 308])('refuses a %i and does not follow it', async (status) => {
    const { url, allowed, requests } = await serve((_request, response) => {
      response.writeHead(status, { location: '/v1/next' }).end();
    });

    await expect(fetchWith({ allowed })(url)).rejects.toThrow('redirect refused');
    expect(requests).toHaveLength(1);
  });

  it('cuts off an answer over the limit', async () => {
    const { url, allowed } = await serve((_request, response) => response.end('x'.repeat(5_000)));
    const send = (maxBytes: number) => fetchWith({ allowed, maxBytes })(url);

    expect(await (await send(5_000)).text()).toHaveLength(5_000);
    await expect((await send(4_999)).text()).rejects.toThrow('answer too long');
  });

  it('ends with its signal, also in the middle of the answer', async () => {
    const { url, allowed } = await serve((_request, response) => {
      response.writeHead(200);
      response.write('{');
    });
    const controller = new AbortController();
    const response = await fetchWith({ allowed })(url, { signal: controller.signal });
    const text = response.text();
    controller.abort();

    await expect(text).rejects.toThrow();
  });

  it('passes on the two headers the client needs', async () => {
    const { url, allowed } = await serve((_request, response) => {
      response
        .writeHead(429, { 'retry-after': '7', 'content-type': 'application/json', 'x-other': '1' })
        .end('{}');
    });

    const { status, headers } = await fetchWith({ allowed })(url);

    expect(status).toBe(429);
    expect(Object.fromEntries(headers)).toEqual({
      'retry-after': '7',
      'content-type': 'application/json',
    });
  });
});

describe('outboundFetch: every call ends', () => {
  const head = (status: string, ...lines: string[]) =>
    [`HTTP/1.1 ${status}`, ...lines, '', ''].join('\r\n');

  it.each([
    ['another protocol', head('101 Switching Protocols', 'Connection: Upgrade', 'Upgrade: other')],
    ['another protocol it does not name', head('101 Switching Protocols')],
    ['no content', head('204 No Content')],
    ['a status there is not', head('999 Other', 'Content-Length: 0')],
    ['something that is not HTTP', 'hello\r\n\r\n'],
  ])(
    'with an error after %s, and closes the connection',
    async (_what, bytes) => {
      const { url, allowed, open } = await serveRaw((socket) => socket.write(bytes));

      await expect(fetchWith({ allowed })(url)).rejects.toThrow();

      await vi.waitFor(() => {
        expect(open.size).toBe(0);
      });
    },
    2_000,
  );

  it.each([
    ['before the answer', ''],
    ['inside the headers', 'HTTP/1.1 200 OK\r\nContent-Le'],
    ['after an interim answer', head('103 Early Hints', 'Link: </a>')],
  ])(
    'with an error when the server hangs up %s',
    async (_when, bytes) => {
      const { url, allowed } = await serveRaw((socket) => socket.end(bytes));

      await expect(fetchWith({ allowed })(url)).rejects.toThrow();
    },
    2_000,
  );

  it('with an error in the body when the server hangs up inside it', async () => {
    const { url, allowed } = await serveRaw((socket) =>
      socket.end(`${head('200 OK', 'Content-Length: 100')}{`),
    );

    const response = await fetchWith({ allowed })(url);

    await expect(response.text()).rejects.toThrow();
  }, 2_000);

  it.each([
    ['says nothing', ''],
    ['sends interim answers only', head('103 Early Hints', 'Link: </a>')],
    ['stops in the headers', 'HTTP/1.1 200 OK\r\nContent-Le'],
  ])(
    'by its signal when the server %s',
    async (_what, bytes) => {
      const { url, allowed, open } = await serveRaw((socket) => socket.write(bytes));

      const call = fetchWith({ allowed })(url, { signal: AbortSignal.timeout(50) });

      await expect(call).rejects.toThrow();
      await vi.waitFor(() => {
        expect(open.size).toBe(0);
      });
    },
    2_000,
  );

  it.each(['a body nobody has read', 'a body read in part'])(
    'with its connection when %s is cancelled',
    async (what) => {
      const { url, allowed, open } = await serveRaw((socket) =>
        socket.write(`${head('200 OK', 'Content-Length: 100')}{`),
      );
      const { body } = await fetchWith({ allowed })(url);
      const reader = body!.getReader();
      if (what === 'a body read in part') await reader.read();

      await reader.cancel();

      await vi.waitFor(() => {
        expect(open.size).toBe(0);
      });
    },
    2_000,
  );

  it('when no connection comes about in time', async () => {
    // A name server that never answers.
    const lookup = vi.fn<NonNullable<OutboundFetchOptions['lookup']>>();

    await expect(
      fetchWith({ lookup, connectTimeoutMs: 30 })('https://api.example.com/v1'),
    ).rejects.toThrow('no connection');
  }, 2_000);

  it('but not by the limit of the connection once there is one', async () => {
    const { url, allowed } = await serveRaw((socket) => {
      setTimeout(() => socket.write(`${head('200 OK', 'Content-Length: 2')}{}`), 120);
    });

    const response = await fetchWith({ allowed, connectTimeoutMs: 40 })(url);

    expect(await response.text()).toBe('{}');
  }, 2_000);
});

describe('outboundFetch: the access key', () => {
  it('is sent, but a client that uses it does not show it, and tells nothing about itself', async () => {
    const { url, allowed, requests } = await serve((_request, response) => response.end('{}'));
    const fetch = fetchWith({ allowed });
    const client = new OpenAI({ baseURL: url, apiKey: 'sealed', maxRetries: 0, fetch });

    await client.chat.completions.create({ model: 'm', messages: [] });

    const { headers } = requests[0]!;
    expect(headers.authorization).toBe(`Bearer ${KEY}`);
    expect(headers).not.toHaveProperty('user-agent');
    expect(Object.keys(headers).filter((name) => name.startsWith('x-stainless-'))).toEqual([]);
    expect(inspect(client, { depth: 10, showHidden: true })).not.toContain(KEY);
  });
});
