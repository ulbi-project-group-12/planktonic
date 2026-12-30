import { existsSync } from 'node:fs';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client.js';
import type { PrismaService } from '../src/core/prisma/prisma.service.js';
import { mayReadEnvFile, ROOT_ENV_FILE } from '../src/core/config/env-file.js';
import { AiRetrievalRepository } from '../src/modules/ai/retrieval/ai-retrieval.repository.js';
import { PROJECT_ID, TEST_CHANNEL_ID, WORKSPACE_ID } from './seed-ids.js';

// Speed of the AI source search (UL-1082): `pnpm --filter @app/api ai-search:measure` after
// `pnpm db:seed`, on a local database only. It writes AI_SEARCH_ROWS chunks (default 50 000) of
// about AI_SEARCH_CHUNK_CHARS characters (default 800) under a model name no embedder has, so the
// app never finds them, and runs the searches of the real `AiRetrievalRepository` without its time
// limit: first with every chunk readable, then with one in a hundred, the slowest questions also
// four at a time. It prints a table of times and indexes, then the `EXPLAIN (ANALYZE, BUFFERS)` of
// each row, and deletes the chunks. Random vectors and made-up words: the plans and the times
// matter, not the hits.

if (mayReadEnvFile() && process.env.DATABASE_URL === undefined && existsSync(ROOT_ENV_FILE)) {
  process.loadEnvFile(ROOT_ENV_FILE);
}
// After the file is read: it may set NODE_ENV too.
if (!['', 'development', 'test'].includes(process.env.NODE_ENV ?? '')) {
  throw new Error('The AI search measurement must not run in production');
}
const connectionString = process.env.DATABASE_URL;
if (connectionString === undefined) throw new Error('DATABASE_URL is not set');
// It writes and deletes rows: never on another machine's database. `?host=` would override the URL's.
const { hostname, searchParams } = new URL(connectionString);
if (!['localhost', '127.0.0.1', '[::1]'].includes(hostname) || searchParams.has('host')) {
  throw new Error('The AI search measurement runs against a local database only');
}

const ROWS = Number(process.env.AI_SEARCH_ROWS ?? 50_000);
const MODEL = 'measure-ai-search';
const CHUNK_CHARS = Number(process.env.AI_SEARCH_CHUNK_CHARS ?? 800);
const RUNS = 10;
/** The AI jobs one worker runs at once. */
const PARALLEL = 4;
const VOCABULARY = 2000;
/** A made-up word and its space take about 7 characters. */
const CHUNK_WORDS = Math.round(CHUNK_CHARS / 7);
/** The k-th made-up word, as the SQL below makes it: letters only, so it is an ordinary word. */
const word = (k: number) =>
  `zq${String(k).replace(/\d/g, (digit) => 'abcdefghij'.charAt(Number(digit)))}`;
const words = (count: number) => Array.from({ length: count }, (_, i) => word(i * 7 + 1)).join(' ');
/**
 * `release` is in 80 % of the chunks, `zanzibar kumquat` in 0.1 %, a made-up word in about 6 % of
 * 800-character chunks and 25 % of 4000-character ones.
 */
const QUESTIONS = [
  { name: 'rare words', text: 'zanzibar kumquat' },
  { name: 'common word', text: 'release' },
  { name: '50 words', text: words(50), slow: true },
  { name: '2000 characters', text: words(VOCABULARY).slice(0, 2000), slow: true },
];
const vector = () => Array.from({ length: 1024 }, () => Math.random() - 0.5);

/** A plan line without the vector and the word lists, which are thousands of characters. */
const short = (line: string) =>
  line.replace(/'\[[^\]]*\]'::vector/g, "'[...]'::vector").slice(0, 200);

async function main(): Promise<void> {
  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString }),
    log: [{ emit: 'event', level: 'query' }],
  });
  const log: { sql: string; params: string }[] = [];
  prisma.$on('query', (event) => {
    log.push({ sql: event.query, params: event.params });
  });
  const repository = new AiRetrievalRepository(prisma as unknown as PrismaService, 10 * 60_000);
  const clean = () => prisma.$executeRaw`DELETE FROM ai_chunks WHERE model = ${MODEL}`;

  try {
    await clean();
    // `WHERE n > 0` ties each subquery to its row, or Postgres would compute it once.
    await prisma.$executeRaw`
      INSERT INTO ai_chunks (source_type, source_id, window_seq, workspace_id, project_id, content,
                             content_hash, model, source_updated_at, embedding)
      SELECT 'TASK'::ai_chunk_source, uuidv7(), n, ${WORKSPACE_ID}::uuid, ${PROJECT_ID}::uuid,
             (SELECT string_agg('zq' || translate((1 + floor(random() * ${VOCABULARY}::int))::int::text,
                                                  '0123456789', 'abcdefghij'), ' ')
              FROM generate_series(1, ${CHUNK_WORDS}::int) WHERE n > 0)
             || CASE WHEN n % 5 <> 0 THEN ' release' ELSE '' END
             || CASE WHEN n % 1000 = 0 THEN ' zanzibar kumquat' ELSE '' END,
             'measure', ${MODEL}, now(),
             (SELECT array_agg(random() - 0.5) FROM generate_series(1, 1024) WHERE n > 0)::real[]::vector
      FROM generate_series(1, ${ROWS}::int) AS n`;

    const [size] = await prisma.$queryRaw<{ chars: number }[]>`
      SELECT avg(length(content))::int AS chars FROM ai_chunks WHERE model = ${MODEL}`;
    console.log(`${String(ROWS)} chunks of ${String(size?.chars)} characters on average`);

    const table = [
      `| readable of ${String(ROWS)} (~${String(size?.chars)} chars) | question | branch | at once | median ms | p95 ms | max ms | indexes |`,
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ];
    const plans: string[] = [];
    for (const readable of ['all', '1 %']) {
      // The rest becomes chunks of a channel that the reader below does not have.
      if (readable !== 'all') {
        await prisma.$executeRaw`
          UPDATE ai_chunks SET channel_id = ${TEST_CHANNEL_ID}::uuid
          WHERE model = ${MODEL} AND window_seq % 100 <> 0`;
      }
      // VACUUM also empties the pending list of the GIN index, as autovacuum would.
      await prisma.$executeRawUnsafe('VACUUM (ANALYZE) ai_chunks');

      const cases = [
        { method: 'findNearest', name: '-', text: '' } as const,
        ...QUESTIONS.flatMap((question) =>
          (['findByText', 'findHybrid'] as const).map((method) => ({ method, ...question })),
        ),
      ];
      for (const { method, name, text, ...question } of cases) {
        const search = {
          workspaceId: WORKSPACE_ID,
          model: MODEL,
          channelIds: [],
          projectIds: [PROJECT_ID],
          vector: vector(),
          text,
        };
        // Four at a time only for what the app runs, on the questions that are slow.
        const atOnce = method === 'findHybrid' && 'slow' in question ? [1, PARALLEL] : [1];
        for (const parallel of atOnce) {
          const times: number[] = [];
          const timed = async () => {
            const started = performance.now();
            await repository[method](search);
            times.push(performance.now() - started);
          };
          log.length = 0;
          for (let run = 0; run < RUNS; run++) {
            await Promise.all(Array.from({ length: parallel }, timed));
          }
          times.sort((a, b) => a - b);
          const captured = log.find((entry) => entry.sql.includes('FROM ai_chunks'));
          if (!captured) throw new Error('The query was not captured from the log');
          const lines = await prisma.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(
            `EXPLAIN (ANALYZE, BUFFERS) ${captured.sql}`,
            ...(JSON.parse(captured.params) as unknown[]),
          );
          const plan = lines.map((line) => short(line['QUERY PLAN'])).join('\n');
          const used = new Set(plan.match(/ai_chunks_\w*(?:idx|pkey|key)\b/g));
          if (plan.includes('Seq Scan on ai_chunks')) used.add('Seq Scan');
          // Nearest rank: of 10 runs, p95 is the slowest.
          const at = (share: number) =>
            (times[Math.ceil(share * times.length) - 1] ?? 0).toFixed(0);
          const row = `| ${readable} | ${name} | ${method} | ${String(parallel)} | ${at(0.5)} | ${at(0.95)} | ${at(1)} | ${[...used].join(', ')} |`;
          table.push(row);
          console.log(row);
          if (parallel === 1) {
            plans.push(`\n=== ${readable} readable, ${name}, ${method} ===\n${plan}`);
          }
        }
      }
    }
    console.log(`\n${table.join('\n')}\n${plans.join('\n')}`);
  } finally {
    await clean();
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
