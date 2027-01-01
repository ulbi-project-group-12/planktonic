// The connection of an own AI provider (UL-950) over TLS, to a local server. Only here the loopback
// address counts as public, so that a name can lead to a server that runs.
import { execFileSync } from 'node:child_process';
import type { LookupAddress } from 'node:dns';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseClosedAddresses } from './outbound-address.js';
import { outboundFetch, type OutboundFetchOptions } from './outbound-fetch.js';

vi.mock('./outbound-address.js', async (original) => {
  const actual = await original<typeof import('./outbound-address.js')>();
  return {
    ...actual,
    isPublicAddress: (address: string) =>
      address === '127.0.0.1' || actual.isPublicAddress(address),
  };
});

const NAME = 'provider.example.com';
const dir = mkdtempSync(join(tmpdir(), 'outbound-'));
const hosts: (string | undefined)[] = [];
let server: Server;
let port: number;
let ca: string;

beforeAll(async () => {
  const [key, cert] = [join(dir, 'key.pem'), join(dir, 'cert.pem')];
  execFileSync(
    'openssl',
    // prettier-ignore
    ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2',
      '-subj', `/CN=${NAME}`, '-addext', `subjectAltName=DNS:${NAME}`, '-keyout', key, '-out', cert],
    { stdio: 'ignore' },
  );
  ca = readFileSync(cert, 'utf8');
  server = createServer({ key: readFileSync(key), cert: ca }, (request, response) => {
    hosts.push(request.headers.host);
    response.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  ({ port } = server.address() as AddressInfo);
});

beforeEach(() => {
  hosts.length = 0;
});

afterAll(() => {
  server.close();
  rmSync(dir, { recursive: true });
});

/** The first answer is the local server; a second question would get a closed address. */
function setup(options: Partial<OutboundFetchOptions> = {}) {
  const answers = ['127.0.0.1', '10.0.0.5'];
  const lookup = vi.fn<NonNullable<OutboundFetchOptions['lookup']>>((_name, _options, callback) => {
    const address: LookupAddress = { address: answers.shift() ?? '10.0.0.5', family: 4 };
    callback(null, [address]);
  });
  const closed = parseClosedAddresses(undefined)!;
  const send = outboundFetch({ apiKey: 'k', allowed: new Set(), closed, lookup, ca, ...options });
  return { send, lookup };
}

describe('outboundFetch over TLS', () => {
  it('connects to the address that was checked, resolves once and keeps the name', async () => {
    const { send, lookup } = setup();

    const response = await send(`https://${NAME}:${String(port)}/v1`);

    expect(response.status).toBe(200);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(hosts).toEqual([`${NAME}:${String(port)}`]);
  });

  it('keeps no connection: the next call resolves and checks again', async () => {
    const { send } = setup();
    const url = `https://${NAME}:${String(port)}/v1`;

    await (await send(url)).text();

    await expect(send(url)).rejects.toThrow('address refused');
    expect(hosts).toHaveLength(1);
  });

  it('refuses a certificate of another name', async () => {
    const { send } = setup();

    await expect(send(`https://other.example.com:${String(port)}/v1`)).rejects.toMatchObject({
      code: 'ERR_TLS_CERT_ALTNAME_INVALID',
    });
    expect(hosts).toEqual([]);
  });

  it('refuses a certificate nobody it trusts has signed', async () => {
    const { send } = setup({ ca: undefined });

    await expect(send(`https://${NAME}:${String(port)}/v1`)).rejects.toMatchObject({
      code: 'DEPTH_ZERO_SELF_SIGNED_CERT',
    });
    expect(hosts).toEqual([]);
  });
});
