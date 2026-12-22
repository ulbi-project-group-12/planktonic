// A local stand-in for the provider's `GET /models` (UL-547): a real HTTP server that records every
// request, and items in the documented shape. While it runs, `fetch` sends requests for OpenRouter
// here, so no test calls the real provider.
import {
  createServer,
  type IncomingHttpHeaders,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';

const OPENROUTER_ORIGIN = 'https://openrouter.ai';

/** One free model as the provider lists it; `fields` replaces whole top-level fields. */
export function catalogItem(id: string, fields: Record<string, unknown> = {}) {
  return {
    id,
    canonical_slug: id,
    name: `Model ${id}`,
    context_length: 131_072,
    pricing: { prompt: '0', completion: '0' },
    supported_parameters: ['max_tokens', 'structured_outputs'],
    top_provider: { context_length: 131_072, max_completion_tokens: 8_192, is_moderated: false },
    expiration_date: null as string | null,
    ...fields,
  };
}

/** The body of a complete answer. */
export const catalogBody = (...items: unknown[]) => ({
  data: items,
  total_count: items.length,
  links: { next: null },
});

export class FakeModelCatalog {
  readonly requests: { method?: string; path?: string; headers: IncomingHttpHeaders }[] = [];
  /** Writes the answer of the next requests. */
  answer: (res: ServerResponse) => void = (res) => res.end();
  /** The OPENAI_BASE_URL that leads here. */
  readonly baseUrl = `${OPENROUTER_ORIGIN}/api/v1`;
  private readonly realFetch = globalThis.fetch;
  private server: Server | undefined;

  /** Answers with these items as a complete list. */
  list(...items: unknown[]): void {
    this.json(catalogBody(...items));
  }

  json(body: unknown, status = 200): void {
    this.text(JSON.stringify(body), status);
  }

  text(body: string, status = 200): void {
    this.answer = (res) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(body);
    };
  }

  async start(): Promise<void> {
    const server = createServer((req, res) => {
      this.requests.push({ method: req.method, path: req.url, headers: req.headers });
      this.answer(res);
    });
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    globalThis.fetch = (input, init) =>
      this.realFetch(
        typeof input === 'string' ? input.replace(OPENROUTER_ORIGIN, origin) : input,
        init,
      );
  }

  async stop(): Promise<void> {
    globalThis.fetch = this.realFetch;
    const { server } = this;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
      // A request the test left hanging on purpose.
      server.closeAllConnections();
    });
  }
}
