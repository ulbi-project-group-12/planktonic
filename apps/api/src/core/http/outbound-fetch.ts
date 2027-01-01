import { type LookupAddress, type LookupAllOptions } from 'node:dns';
import { lookup as systemLookup } from 'node:dns';
import { type IncomingMessage, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { type BlockList, isIP, type LookupFunction } from 'node:net';
import {
  type AllowedHosts,
  isAllowed,
  isPublicAddress,
  outboundBaseUrl,
} from './outbound-address.js';

/** An answer longer than this is cut off: a chat completion is a few dozen kilobytes. */
export const OUTBOUND_MAX_BYTES = 2_000_000;

/** To resolve the name, connect and finish the TLS handshake. */
export const OUTBOUND_CONNECT_TIMEOUT_MS = 10_000;

/** All that is passed on: the client's own headers also tell the version and system of the server. */
const SENT_HEADERS = ['accept', 'content-type'];
const READ_HEADERS = ['content-type', 'retry-after'];

type Lookup = (
  hostname: string,
  options: LookupAllOptions,
  callback: (error: NodeJS.ErrnoException | null, addresses?: LookupAddress[]) => void,
) => void;

export interface OutboundFetchOptions {
  /** Sent as the bearer token. Kept in this closure only, so the client that uses it cannot show it. */
  apiKey: string;
  /** Hosts an operator let through: their addresses are not checked. */
  allowed: AllowedHosts;
  /** More closed addresses than the special ranges: the operator's own servers. */
  closed: BlockList;
  /** Tests only. */
  lookup?: Lookup;
  maxBytes?: number;
  connectTimeoutMs?: number;
  ca?: string;
}

/**
 * A `fetch` for an address a user typed (UL-950), on `node:https`. Each call opens a connection of its
 * own and checks where it goes: every address the name resolves to must be public, and the socket
 * connects to one of exactly those, as `lookup` is the only resolution there is. An IP address in the URL
 * is never resolved, so it is checked before.
 *
 * `node:https` follows no redirect; one is refused here. The certificate is checked against the name.
 * No error says which rule refused, so an answer built from it tells nothing about the network.
 */
export function outboundFetch(options: OutboundFetchOptions) {
  const { apiKey, allowed, closed, ca } = options;
  const maxBytes = options.maxBytes ?? OUTBOUND_MAX_BYTES;
  const connectTimeoutMs = options.connectTimeoutMs ?? OUTBOUND_CONNECT_TIMEOUT_MS;
  const resolve = options.lookup ?? systemLookup;
  const isOpen = (address: string) => isPublicAddress(address, closed);

  /** One closed address refuses the name: which of them is used is not ours to choose. */
  const checkedLookup: LookupFunction = (hostname, { all, family, hints }, callback) => {
    resolve(hostname, { family, hints, all: true }, (error, addresses) => {
      const [first] = addresses ?? [];
      if (error || !addresses || !first || !addresses.every(({ address }) => isOpen(address))) {
        callback(error ?? new Error('address refused'), '', 0);
      } else if (all) callback(null, addresses);
      else callback(null, first.address, first.family);
    });
  };

  return (input: string | URL | Request, init: RequestInit = {}): Promise<Response> =>
    new Promise((answer, reject) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const literal = url.hostname.replace(/^\[|\]$/g, '');
      const trusted = isAllowed(url, allowed);
      if (
        outboundBaseUrl(url.href, allowed) === null ||
        (!trusted && isIP(literal) !== 0 && !isOpen(literal))
      ) {
        reject(new Error('address refused'));
        return;
      }
      const given = new Headers(init.headers);
      const headers: Record<string, string> = { authorization: `Bearer ${apiKey}` };
      for (const name of SENT_HEADERS) {
        const value = given.get(name);
        if (value !== null) headers[name] = value;
      }
      const secure = url.protocol === 'https:';
      const request = (secure ? httpsRequest : httpRequest)(url, {
        method: init.method ?? 'GET',
        headers,
        // No pool: a connection that is used again would not be checked again.
        agent: false,
        signal: init.signal ?? undefined,
        ...(trusted ? {} : { lookup: checkedLookup }),
        ...(secure ? { rejectUnauthorized: true, ca } : {}),
      });
      const connecting = setTimeout(() => {
        // Not worded as a timeout: the client would count it as a call that may have been paid for.
        request.destroy(new Error('no connection'));
      }, connectTimeoutMs);
      const connected = () => {
        clearTimeout(connecting);
      };
      request.once('socket', (socket) => {
        socket.once(secure ? 'secureConnect' : 'connect', connected);
      });
      request.on('error', reject);
      request.once('close', () => {
        connected();
        // Changes nothing after an answer or an error. Without either the call ends here.
        reject(new Error('no answer'));
      });
      request.once('response', (response) => {
        try {
          answer(toResponse(response, maxBytes));
        } catch (error) {
          response.destroy();
          reject(error instanceof Error ? error : new Error('unusable answer'));
        }
      });
      request.end(init.body as string | undefined);
    });
}

function toResponse(response: IncomingMessage, maxBytes: number): Response {
  const status = response.statusCode ?? 0;
  if (status >= 300 && status < 400) throw new Error('redirect refused');
  const headers = new Headers();
  for (const name of READ_HEADERS) {
    const value = response.headers[name];
    if (typeof value === 'string') headers.set(name, value);
  }
  return new Response(bodyOf(response, maxBytes), { status, headers });
}

/** The body, up to `maxBytes`. Its end, an error and a cancel each close the connection. */
function bodyOf(response: IncomingMessage, maxBytes: number): ReadableStream<Uint8Array> {
  const chunks = (response as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
  let size = 0;
  return new ReadableStream<Uint8Array>({
    async pull(body) {
      const next = await chunks.next();
      if (next.done) {
        body.close();
        return;
      }
      size += next.value.length;
      if (size > maxBytes) {
        response.destroy();
        throw new Error('answer too long');
      }
      body.enqueue(new Uint8Array(next.value));
    },
    cancel() {
      // Not by the iterator: one that was never asked does not know the response.
      response.destroy();
    },
  });
}
