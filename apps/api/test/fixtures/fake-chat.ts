// A local OpenAI-compatible chat server with a script per model (UL-548): it records which model
// each request named, so a test can tell the tries of a model chain apart. The bodies of the two
// kinds of 429 follow OpenRouter's documentation; no test calls the real provider.
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeReply {
  status: number;
  headers?: Record<string, string>;
  body: unknown;
  /** How the body ends: whole (default), never after its first half, or cut off there. */
  ends?: 'stalls' | 'cut';
}

export type FakeAnswer = FakeReply | (() => FakeReply | Promise<FakeReply>);

/** Tokens of every 200. */
export const FAKE_USAGE = { prompt_tokens: 70, completion_tokens: 30, total_tokens: 100 };

/** A complete answer with this content. */
export const says = (content: string): FakeReply => ({
  status: 200,
  body: {
    id: 'chatcmpl-fake',
    object: 'chat.completion',
    created: 0,
    model: 'fake-model',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: FAKE_USAGE,
  },
});

/** The model's own provider refuses; `echo` is what it repeats of the request. */
export const upstream429 = (echo = 'overloaded', retryAfter?: number): FakeReply => ({
  status: 429,
  headers: retryAfter === undefined ? {} : { 'retry-after': String(retryAfter) },
  body: {
    error: { message: echo, code: 429, metadata: { provider_name: 'Upstream', raw: echo } },
  },
});

/** The limit of our own key. */
export const key429 = (retryAfter: number): FakeReply => ({
  status: 429,
  headers: { 'retry-after': String(retryAfter) },
  body: {
    error: {
      message: 'Rate limit exceeded',
      code: 429,
      metadata: { headers: { 'X-RateLimit-Remaining': '0' }, provider_name: null },
    },
  },
});

export const fails = (status: number, message = 'down'): FakeReply => ({
  status,
  body: { error: { message, code: status } },
});

/** OpenRouter's whole answer about an id it does not know (live, 2027-01-01). */
export const unknownModel = (model: string): FakeReply =>
  fails(400, `${model} is not a valid model ID`);

/** A moderation refusal of the model's provider, as OpenRouter documents it; it quotes the text. */
export const moderated = (flagged: string): FakeReply => ({
  status: 403,
  body: {
    error: {
      message: `Flagged: ${flagged}`,
      code: 403,
      metadata: {
        ...{ reasons: ['violence'], flagged_input: flagged },
        ...{ provider_name: 'Upstream', model_slug: 'vendor/one' },
      },
    },
  },
});

/** A provider that failed after its 200 was sent, as OpenRouter documents it. */
export const failsIn200 = (code: number): FakeReply => ({
  status: 200,
  body: { id: 'gen-fake', error: { message: 'down', code, metadata: {} } },
});

export class FakeChat {
  /** The model of every request, in order. */
  readonly asked: string[] = [];
  /** The body of every request, in the same order: what has left the server. */
  readonly bodies: string[] = [];
  baseURL = '';
  private readonly scripts = new Map<string, FakeAnswer[]>();
  private server: Server | undefined;

  constructor(private readonly byDefault: FakeReply) {}

  /** The next answers of `model`; once they run out it answers the default. */
  script(model: string, ...answers: FakeAnswer[]): void {
    this.scripts.set(model, answers);
  }

  countOf(model: string): number {
    return this.asked.filter((asked) => asked === model).length;
  }

  reset(): void {
    this.asked.length = 0;
    this.bodies.length = 0;
    this.scripts.clear();
  }

  async start(): Promise<void> {
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const { model } = JSON.parse(body) as { model: string };
        this.bodies.push(body);
        void this.answer(model, response);
      });
    });
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    this.baseURL = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1`;
  }

  async stop(): Promise<void> {
    const { server } = this;
    server?.closeAllConnections();
    await new Promise<void>((resolve) => {
      if (server)
        server.close(() => {
          resolve();
        });
      else resolve();
    });
  }

  private async answer(model: string, response: ServerResponse): Promise<void> {
    this.asked.push(model);
    const next = this.scripts.get(model)?.shift() ?? this.byDefault;
    try {
      const { status, headers, body, ends } = typeof next === 'function' ? await next() : next;
      const text = body === undefined ? '' : JSON.stringify(body);
      response.writeHead(status, { 'content-type': 'application/json', ...headers });
      if (ends === undefined) {
        response.end(text);
        return;
      }
      response.write(text.slice(0, text.length / 2), () => {
        if (ends === 'cut') response.destroy();
      });
    } catch {
      response.destroy();
    }
  }
}
