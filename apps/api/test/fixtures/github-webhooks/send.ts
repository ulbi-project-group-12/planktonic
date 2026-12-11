// Signs a GitHub delivery fixture with the local webhook secret and posts it to the local api
// (UL-320), as GitHub would: `X-Hub-Signature-256` is the HMAC-SHA256 of the body file's exact
// bytes, never of a parsed and re-serialized JSON. Run it with Node, which strips the types:
//
//   pnpm --filter @app/api webhook:send pull-request-opened
//   pnpm --filter @app/api webhook:send pull-request-opened --new-delivery
//   pnpm --filter @app/api webhook:send --list
//
// The secret is GITHUB_APP_WEBHOOK_SECRET (the script's pnpm entry loads the repo-root .env).
// The same fixture twice is a redelivery (same X-GitHub-Delivery); --new-delivery sends it as a
// new delivery. Node built-ins only.
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const DIRECTORY = fileURLToPath(new URL('.', import.meta.url));

export interface FixtureHeaders {
  'x-github-event': string;
  'x-github-delivery': string;
}

/** `index.json`: fixture name → the headers GitHub sent with its body. */
export function fixtureIndex(): Record<string, FixtureHeaders> {
  return JSON.parse(readFileSync(`${DIRECTORY}index.json`, 'utf8')) as Record<
    string,
    FixtureHeaders
  >;
}

/** The body file's bytes, untouched. */
export function fixtureBody(name: string): Buffer {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error(`Not a fixture name: ${name}`);
  return readFileSync(`${DIRECTORY}${name}.json`);
}

export function signWebhookBody(secret: string, body: Buffer): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

export interface SignedDelivery {
  headers: Record<string, string>;
  body: Buffer;
}

/** The request GitHub would send for this fixture. */
export function signedDelivery(
  name: string,
  secret: string,
  options: { deliveryId?: string } = {},
): SignedDelivery {
  const headers = fixtureIndex()[name];
  if (!headers) throw new Error(`No fixture ${name}; see --list`);
  const body = fixtureBody(name);
  return {
    headers: {
      'content-type': 'application/json',
      'user-agent': 'GitHub-Hookshot/local-fixture',
      'x-github-event': headers['x-github-event'],
      'x-github-delivery': options.deliveryId ?? headers['x-github-delivery'],
      'x-hub-signature-256': signWebhookBody(secret, body),
    },
    body,
  };
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      url: { type: 'string' },
      'new-delivery': { type: 'boolean', default: false },
      delivery: { type: 'string' },
      list: { type: 'boolean', default: false },
    },
  });
  if (values.list) {
    for (const [name, headers] of Object.entries(fixtureIndex())) {
      console.log(`${name}\t${headers['x-github-event']}`);
    }
    return;
  }
  const [name] = positionals;
  if (!name) throw new Error('Usage: webhook:send <fixture> [--new-delivery] [--url <url>]');
  const secret = process.env.GITHUB_APP_WEBHOOK_SECRET?.trim();
  if (!secret) throw new Error('Set GITHUB_APP_WEBHOOK_SECRET (repo-root .env) first');
  // An empty API_PORT means the default, as in the api's env schema.
  const port = process.env.API_PORT?.trim() === '' ? undefined : process.env.API_PORT?.trim();
  const url = values.url ?? `http://127.0.0.1:${port ?? '3001'}/api/github/webhooks`;
  const deliveryId = values['new-delivery'] ? randomUUID() : values.delivery;
  const { headers, body } = signedDelivery(name, secret, deliveryId ? { deliveryId } : {});

  const response = await fetch(url, { method: 'POST', headers, body });
  console.log(
    `${name} → ${url}: ${String(response.status)} (delivery ${headers['x-github-delivery'] ?? ''})`,
  );
  if (!response.ok) process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
