// A local stand-in for an OpenAI-compatible `POST /v1/embeddings` (UL-387): a real HTTP server that
// records every request and answers each text with a vector derived from it. No test calls a real
// provider. `reset()` between tests.
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeEmbeddingsRequest {
  path: string;
  authorization: string | undefined;
  body: { model: string; input: string[]; encoding_format?: string } & Record<string, unknown>;
}

export interface FakeEmbeddingsFailure {
  status: number;
  /** Seconds, sent as `Retry-After`. */
  retryAfter?: number;
  /** The provider's machine-readable reason, e.g. `insufficient_quota`. */
  code?: string;
}

/** How a 200 answer differs from a correct one. */
export interface FakeEmbeddingsAnswer {
  /** Leaves out this many vectors at the end. */
  missing?: number;
  /** The length of every vector. */
  dimension?: number;
  /** Puts a value into the last vector that is not a finite number: JSON writes NaN as null. */
  notANumber?: boolean;
  /** Puts a finite number into the last vector that float4 cannot hold. */
  tooLarge?: boolean;
  /** Makes every value of the last vector this one. */
  allValues?: number;
  /** Answers every text that contains this with a vector of zeros. */
  zeroFor?: string;
  /** Answers 400 to a request with a text that contains this. */
  failFor?: string;
  /** Lists the items in the reverse order, each with its right `index`. */
  shuffled?: boolean;
  /** Gives every item the index 0. */
  sameIndex?: boolean;
  /** `prompt_tokens`; null leaves the whole `usage` out. */
  promptTokens?: number | null;
  /** Sends the headers and the start of the body, and never the rest. */
  stalled?: boolean;
}

/** The same text always gets the same vector. Every value is exact in pgvector's float4. */
export function fakeEmbedding(text: string, dimension = 1024): number[] {
  const values: number[] = [];
  for (let block = 0; values.length < dimension; block += 1) {
    const bytes = createHash('sha256')
      .update(`${String(block)}\n${text}`)
      .digest();
    for (const byte of bytes) values.push((byte - 127.5) / 128);
  }
  return values.slice(0, dimension);
}

export class FakeEmbeddings {
  readonly requests: FakeEmbeddingsRequest[] = [];
  /** The next requests take one each: a failure to answer with, or null for a normal answer. */
  failures: (FakeEmbeddingsFailure | null)[] = [];
  answer: FakeEmbeddingsAnswer = {};
  /** Runs while a request is open, before its answer. */
  whileOpen: ((request: FakeEmbeddingsRequest) => Promise<void> | void) | undefined;
  private server: Server | undefined;

  /** The EMBED_BASE_URL that leads here; valid after `start()`. */
  get baseUrl(): string {
    return `http://127.0.0.1:${String((this.server?.address() as AddressInfo).port)}/v1`;
  }

  /** Every text received, request by request. */
  get inputs(): string[][] {
    return this.requests.map(({ body }) => body.input);
  }

  reset(): void {
    this.requests.length = 0;
    this.failures = [];
    this.answer = {};
    this.whileOpen = undefined;
  }

  async start(): Promise<void> {
    const server = createServer((req, res) => {
      this.handle(req, res).catch((error: unknown) => {
        res.destroy(error instanceof Error ? error : undefined);
      });
    });
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  }

  async stop(): Promise<void> {
    const { server } = this;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
      server.closeAllConnections();
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const request: FakeEmbeddingsRequest = {
      path: req.url ?? '',
      authorization: req.headers.authorization,
      body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as FakeEmbeddingsRequest['body'],
    };
    this.requests.push(request);
    const { failFor } = this.answer;
    const refused =
      failFor !== undefined && request.body.input.some((text) => text.includes(failFor));
    const failure = this.failures.shift() ?? (refused ? { status: 400 } : null);
    await this.whileOpen?.(request);
    if (failure) {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (failure.retryAfter !== undefined) headers['retry-after'] = String(failure.retryAfter);
      res.writeHead(failure.status, headers);
      // Providers do repeat the input in their errors, so every failure here does.
      const message = `cannot embed: ${request.body.input.join(' ')}`;
      res.end(JSON.stringify({ error: { message, code: failure.code ?? null } }));
      return;
    }
    if (request.path !== '/v1/embeddings') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (this.answer.stalled) {
      res.write('{"object":');
      return;
    }
    res.end(JSON.stringify(this.bodyFor(request)));
  }

  private bodyFor({ body: { model, input } }: FakeEmbeddingsRequest) {
    const { missing = 0, dimension, notANumber, tooLarge, shuffled, sameIndex } = this.answer;
    const { promptTokens = input.join('').length, allValues, zeroFor } = this.answer;
    const data = input.slice(0, input.length - missing).map((text, index) => ({
      object: 'embedding',
      index: sameIndex ? 0 : index,
      embedding:
        zeroFor !== undefined && text.includes(zeroFor)
          ? fakeEmbedding(text, dimension).fill(0)
          : fakeEmbedding(text, dimension),
    }));
    if (notANumber) data.at(-1)?.embedding.splice(-1, 1, Number.NaN);
    if (tooLarge) data.at(-1)?.embedding.splice(-1, 1, 1e39);
    if (allValues !== undefined) data.at(-1)?.embedding.fill(allValues);
    if (shuffled) data.reverse();
    return {
      object: 'list',
      model,
      data,
      ...(promptTokens === null
        ? {}
        : { usage: { prompt_tokens: promptTokens, total_tokens: promptTokens } }),
    };
  }
}
