import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it } from 'vitest';
import type { Env } from '../../core/config/env.js';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import type { SearchLimits } from '../../core/prisma/search-limits.js';
import { SearchPrismaService } from '../../core/prisma/search-prisma.service.js';
import { SearchBudget, SearchBusyError, SearchTimeoutError } from './search-budget.js';
import { type MessageSearch, SearchRepository } from './search.repository.js';

// The limits of a search against the real Prisma client, driver adapter and pg pool (UL-907). Only
// the server is a stand-in that speaks enough of the Postgres protocol, so the errors these
// libraries really give are checked without a database. Real Postgres: search-limits.int-spec.ts.

/** What the stand-in answers to one statement: nothing found, or an SQLSTATE. */
type Answer = 'ok' | { sqlstate: string };

interface Statement {
  connection: number;
  sql: string;
  params: string[];
}

const int16 = (value: number) => {
  const buffer = Buffer.alloc(2);
  buffer.writeInt16BE(value);
  return buffer;
};
const int32 = (value: number) => {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32BE(value);
  return buffer;
};
const text = (value: string) => Buffer.from(`${value}\0`);
const frame = (type: string, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from(type), int32(body.length + 4), body]);
};
/** One text column and no rows. */
const EMPTY_RESULT = Buffer.concat([
  frame('T', int16(1), text('id'), int32(0), int16(0), int32(25), int16(-1), int32(-1), int16(0)),
  frame('C', text('SELECT 0')),
]);

function bindParams(body: Buffer): string[] {
  let at = body.indexOf(0) + 1;
  at = body.indexOf(0, at) + 1;
  at += 2 + 2 * body.readInt16BE(at);
  const count = body.readInt16BE(at);
  at += 2;
  return Array.from({ length: count }, () => {
    const length = body.readInt32BE(at);
    const value = length < 0 ? '' : body.toString('utf8', at + 4, at + 4 + length);
    at += 4 + Math.max(0, length);
    return value;
  });
}

class PostgresStandIn {
  readonly statements: Statement[] = [];
  answer: (statement: Statement) => Answer | Promise<Answer> = () => 'ok';
  private connections = 0;
  private readonly sockets = new Set<Socket>();

  private constructor(private readonly server: Server) {
    server.on('connection', (socket) => {
      this.serve(socket, (this.connections += 1));
    });
  }

  static async start(): Promise<PostgresStandIn> {
    const server = createServer();
    const standIn = new PostgresStandIn(server);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    return standIn;
  }

  get url(): string {
    return `postgresql://u:p@127.0.0.1:${String((this.server.address() as AddressInfo).port)}/x`;
  }

  /** The statements in order, without their parameters. */
  sql(): string[] {
    return this.statements.map(({ sql }) => sql.trim());
  }

  get openConnections(): number {
    return this.sockets.size;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise((resolve) => {
      this.server.close(resolve);
    });
  }

  private serve(socket: Socket, connection: number): void {
    this.sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => this.sockets.delete(socket));
    let pending = Buffer.alloc(0);
    let started = false;
    let sql = '';
    let params: string[] = [];
    let status = 'I';
    let queue = Promise.resolve();

    const run = (statement: Statement, extended: boolean) => {
      queue = queue.then(async () => {
        this.statements.push(statement);
        const answer = await this.answer(statement);
        if (/^(COMMIT|ROLLBACK)/.test(statement.sql)) status = 'I';
        else if (statement.sql.startsWith('BEGIN')) status = 'T';
        else if (answer !== 'ok') status = 'E';
        const result =
          answer === 'ok'
            ? extended
              ? Buffer.concat([frame('1'), frame('2'), EMPTY_RESULT])
              : frame('C', text(statement.sql))
            : frame(
                'E',
                ...['SERROR', 'VERROR', `C${answer.sqlstate}`, 'Mrefused'].map(text),
                Buffer.from([0]),
              );
        socket.write(Buffer.concat([result, frame('Z', Buffer.from(status))]));
      });
    };

    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        const head = started ? 1 : 0;
        if (pending.length < head + 4) return;
        const end = head + pending.readInt32BE(head);
        if (pending.length < end) return;
        const type = started ? String.fromCharCode(pending[0]!) : 'startup';
        const body = pending.subarray(head + 4, end);
        pending = pending.subarray(end);
        if (type === 'startup') {
          started = true;
          socket.write(Buffer.concat([frame('R', int32(0)), frame('Z', Buffer.from('I'))]));
        } else if (type === 'Q') {
          run({ connection, sql: body.toString('utf8', 0, body.length - 1), params: [] }, false);
        } else if (type === 'P') {
          const from = body.indexOf(0) + 1;
          sql = body.toString('utf8', from, body.indexOf(0, from));
        } else if (type === 'B') {
          params = bindParams(body);
        } else if (type === 'S') {
          run({ connection, sql, params }, true);
        }
      }
    });
  }
}

// `poolWaitMs` also covers opening a connection, so only the tests about waiting make it short.
const LIMITS: SearchLimits = { budgetMs: 1000, minStepMs: 100, poolSize: 2, poolWaitMs: 2000 };

const SEARCH: MessageSearch = {
  readableChannelIds: ['00000000-0000-7000-8000-000000000003'],
  text: 'deploy',
  withoutPullRequests: false,
  after: null,
  take: 21,
};

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function open(limits: Partial<SearchLimits> = {}) {
  const postgres = await PostgresStandIn.start();
  cleanups.push(() => postgres.stop());
  const all = { ...LIMITS, ...limits };
  const config = { get: () => postgres.url } as unknown as ConfigService<Env, true>;
  const client = new SearchPrismaService(config, all);
  cleanups.push(() => client.onApplicationShutdown());
  // Any use of the pool of the app by a search query fails the test.
  const repository = new SearchRepository({} as PrismaService, client, all);
  return { postgres, client, repository, budget: () => new SearchBudget(all) };
}

const isSearch = ({ sql }: Statement) => sql.includes('WITH hit AS');
/** Answers a search query only after `wait`. */
const after =
  (wait: () => Promise<unknown>) =>
  async (statement: Statement): Promise<Answer> => {
    if (isSearch(statement)) await wait();
    return 'ok';
  };
const timeoutOf = (statements: Statement[]) =>
  statements
    .filter(({ sql }) => sql.includes("set_config('statement_timeout', $1, true)"))
    .map(({ params }) => Number(params[0]));

describe('SearchRepository within its limits (UL-907)', () => {
  it('sets the time left on the transaction before each search query', async () => {
    const { postgres, repository, budget } = await open();
    await expect(repository.searchMessages(SEARCH, budget())).resolves.toEqual([]);
    await repository.headlines([{ id: SEARCH.readableChannelIds[0]!, text: 'a' }], 'a', budget());

    const kinds = postgres
      .sql()
      .map((sql) => /^(BEGIN|COMMIT|SELECT set_config|\w+)/.exec(sql)![0]);
    expect(kinds).toEqual([
      ...['BEGIN', 'SELECT set_config', 'WITH', 'COMMIT'],
      ...['BEGIN', 'SELECT set_config', 'SELECT', 'COMMIT'],
    ]);
    for (const ms of timeoutOf(postgres.statements)) {
      expect(ms).toBeGreaterThan(LIMITS.minStepMs);
      expect(ms).toBeLessThanOrEqual(LIMITS.budgetMs);
    }
  });

  it('gives the similarity query only what the full-text query left', async () => {
    const { postgres, repository, budget } = await open();
    postgres.answer = after(() => sleep(300));
    const shared = budget();
    await repository.searchMessages(SEARCH, shared);
    await repository.searchMessagesBySimilarity(SEARCH, shared);

    const [first, second] = timeoutOf(postgres.statements);
    // A timer may fire a millisecond early.
    expect(first! - second!).toBeGreaterThanOrEqual(295);
  });

  it('leaves no statement of the similarity search outside its time', async () => {
    const { postgres, repository, budget } = await open();
    await repository.searchMessagesBySimilarity(SEARCH, budget());

    // One statement sets both, so the time left is not read before a second one runs.
    const [settings, ...rest] = postgres.sql().filter((sql) => !/^(BEGIN|COMMIT)/.test(sql));
    expect(settings).toContain("set_config('statement_timeout'");
    expect(settings).toContain("set_config('pg_trgm.word_similarity_threshold'");
    expect(rest).toEqual([expect.stringMatching(/^WITH hit AS/)]);
  });

  it.each(['searchMessages', 'searchMessagesBySimilarity'] as const)(
    '%s: an answer that comes after the time is up is a time-out, not a success',
    async (method) => {
      const { postgres, repository, budget } = await open({ budgetMs: 800, minStepMs: 10 });
      // Settings that come late leave the search a limit that ends after the budget. Prisma's own
      // limit is a second later, so it is not what ends this one.
      postgres.answer = async ({ sql }): Promise<Answer> => {
        if (sql.includes('set_config')) await sleep(900);
        return 'ok';
      };
      await expect(repository[method](SEARCH, budget())).rejects.toBeInstanceOf(SearchTimeoutError);
      expect(postgres.statements.some(isSearch)).toBe(true);
    },
  );

  it('keeps an answer that leaves less time than another query needs', async () => {
    const { postgres, repository, budget } = await open({ budgetMs: 2000, minStepMs: 1500 });
    postgres.answer = after(() => sleep(600));
    await expect(repository.searchMessages(SEARCH, budget())).resolves.toEqual([]);
  });

  it('does not start a query when too little time is left', async () => {
    const { postgres, repository } = await open();
    const spent = new SearchBudget({ budgetMs: 50, minStepMs: 100 });
    await expect(repository.searchMessagesBySimilarity(SEARCH, spent)).rejects.toBeInstanceOf(
      SearchTimeoutError,
    );
    expect(postgres.statements).toEqual([]);
  });

  it('reports a statement cut off by Postgres and gives its connection back clean', async () => {
    const { postgres, repository, budget } = await open({ poolSize: 1 });
    postgres.answer = (statement) => (isSearch(statement) ? { sqlstate: '57014' } : 'ok');
    await expect(repository.searchMessages(SEARCH, budget())).rejects.toBeInstanceOf(
      SearchTimeoutError,
    );
    expect(postgres.sql().at(-1)).toBe('ROLLBACK');

    postgres.answer = () => 'ok';
    await expect(repository.searchMessages(SEARCH, budget())).resolves.toEqual([]);
    expect(new Set(postgres.statements.map(({ connection }) => connection))).toEqual(new Set([1]));
  });

  it('does not take another database error for a time limit', async () => {
    const { postgres, repository, budget } = await open();
    postgres.answer = (statement) => (isSearch(statement) ? { sqlstate: '42501' } : 'ok');
    const error: unknown = await repository
      .searchMessages(SEARCH, budget())
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'P2010' });
  });

  it('is busy, not timed out, when every connection of the pool is taken', async () => {
    const { postgres, repository, budget } = await open({ budgetMs: 5000, poolWaitMs: 500 });
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    postgres.answer = after(() => held);
    const slow = [1, 2].map(() => repository.searchMessages(SEARCH, budget()));
    await expect
      .poll(() => postgres.statements.filter(isSearch).length, { timeout: 5000 })
      .toBe(LIMITS.poolSize);

    await expect(repository.searchMessages(SEARCH, budget())).rejects.toBeInstanceOf(
      SearchBusyError,
    );
    release!();
    await expect(Promise.all(slow)).resolves.toEqual([[], []]);
    expect(new Set(postgres.statements.map(({ connection }) => connection)).size).toBe(2);
    await expect(repository.searchMessages(SEARCH, budget())).resolves.toEqual([]);
  });

  it('is neither when the database cannot be reached', async () => {
    const { postgres, repository, budget } = await open();
    await postgres.stop();
    const error: unknown = await repository
      .searchMessages(SEARCH, budget())
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SearchBusyError);
    expect(error).not.toBeInstanceOf(SearchTimeoutError);
  });

  it('ends as timed out when the answer comes after the limit of the transaction', async () => {
    const { postgres, repository, budget } = await open({ budgetMs: 500, minStepMs: 10 });
    // Postgres never cancels here: as with a server that is too busy to do it in time.
    postgres.answer = after(() => sleep(2000));
    await expect(repository.searchMessages(SEARCH, budget())).rejects.toBeInstanceOf(
      SearchTimeoutError,
    );
  });

  it('does not take a transaction that could not start for a time limit', async () => {
    const { postgres, repository, budget } = await open({ poolWaitMs: 500 });
    // The connection is there, but BEGIN gets no answer within Prisma's `maxWait`.
    postgres.answer = async ({ sql }): Promise<Answer> => {
      if (sql.startsWith('BEGIN')) await sleep(2000);
      return 'ok';
    };
    const error: unknown = await repository
      .searchMessages(SEARCH, budget())
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'P2028' });
  });

  it('closes its connections in the last shutdown phase', async () => {
    const { postgres, client, repository, budget } = await open();
    postgres.answer = after(() => sleep(200));
    const search = repository.searchMessages(SEARCH, budget());
    await expect.poll(() => postgres.statements.some(isSearch), { timeout: 5000 }).toBe(true);
    await search;
    expect(postgres.openConnections).toBe(1);
    await client.onApplicationShutdown();
    await expect.poll(() => postgres.openConnections, { timeout: 5000 }).toBe(0);
  });

  it('asks nothing when the caller reads no channel', async () => {
    const { postgres, repository, budget } = await open();
    const nobody = { ...SEARCH, readableChannelIds: [] };
    await expect(repository.searchMessages(nobody, budget())).resolves.toEqual([]);
    await expect(repository.searchMessagesBySimilarity(nobody, budget())).resolves.toEqual([]);
    expect(postgres.statements).toEqual([]);
  });
});
