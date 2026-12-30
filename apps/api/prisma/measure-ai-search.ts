import { existsSync } from 'node:fs';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client.js';
import type { PrismaService } from '../src/core/prisma/prisma.service.js';
import { mayReadEnvFile, ROOT_ENV_FILE } from '../src/core/config/env-file.js';
import { AiRetrievalRepository } from '../src/modules/ai/retrieval/ai-retrieval.repository.js';
import { PROJECT_ID, WORKSPACE_ID } from './seed-ids.js';

// Speed of the AI source search (UL-1082): `pnpm --filter @app/api ai-search:measure` after
// `pnpm db:seed`. It writes AI_SEARCH_ROWS chunks (default 50 000) under a model name no embedder
// has, so the app never finds them, runs the three searches of the real `AiRetrievalRepository`
// without its time limit, prints their times and `EXPLAIN (ANALYZE, BUFFERS)`, and deletes the
// chunks. Random vectors and words: the plans and the order of the times matter, not the hits.

if (!['', 'development', 'test'].includes(process.env.NODE_ENV ?? '')) {
  throw new Error('The AI search measurement must not run in production');
}
if (mayReadEnvFile() && process.env.DATABASE_URL === undefined && existsSync(ROOT_ENV_FILE)) {
  process.loadEnvFile(ROOT_ENV_FILE);
}
const connectionString = process.env.DATABASE_URL;
if (connectionString === undefined) throw new Error('DATABASE_URL is not set');

const ROWS = Number(process.env.AI_SEARCH_ROWS ?? 50_000);
const MODEL = 'measure-ai-search';
const RUNS = 5;
const WORDS =
  'release deploy server library status review backlog login cache queue index migration'
    .split(' ')
    .concat('релиз сервер задача ошибка проверка очередь поиск решение'.split(' '));
/** Common words, which match most rows: the slowest case of the text branch. */
const QUESTION = 'why is the release status of the server library still in review, PLAT-123?';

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
      INSERT INTO ai_chunks (source_type, source_id, workspace_id, project_id, content,
                             content_hash, model, source_updated_at, embedding)
      SELECT 'TASK', uuidv7(), ${WORKSPACE_ID}::uuid, ${PROJECT_ID}::uuid,
             (SELECT string_agg((${WORDS}::text[])[1 + floor(random() * ${WORDS.length}::int)::int], ' ')
              FROM generate_series(1, 120) WHERE n > 0) || ' PLAT-' || (n % 1000),
             'measure', ${MODEL}, now(),
             (SELECT array_agg(random() - 0.5) FROM generate_series(1, 1024) WHERE n > 0)::real[]::vector
      FROM generate_series(1, ${ROWS}::int) AS n`;
    await prisma.$executeRaw`ANALYZE ai_chunks`;
    console.log(`Corpus: ${String(ROWS)} readable chunks`);

    const search = {
      workspaceId: WORKSPACE_ID,
      model: MODEL,
      channelIds: [],
      projectIds: [PROJECT_ID],
      vector: Array.from({ length: 1024 }, () => Math.random() - 0.5),
      text: QUESTION,
    };
    for (const method of ['findNearest', 'findByText', 'findHybrid'] as const) {
      const times: number[] = [];
      for (let run = 0; run < RUNS; run++) {
        log.length = 0;
        const started = performance.now();
        await repository[method](search);
        times.push(performance.now() - started);
      }
      times.sort((a, b) => a - b);
      console.log(
        `\n=== ${method}: median ${(times[Math.floor(RUNS / 2)] ?? 0).toFixed(0)} ms, ` +
          `max ${(times.at(-1) ?? 0).toFixed(0)} ms ===`,
      );
      const captured = log.find((entry) => entry.sql.includes('FROM ai_chunks'));
      if (!captured) throw new Error('The query was not captured from the log');
      const plan = await prisma.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(
        `EXPLAIN (ANALYZE, BUFFERS) ${captured.sql}`,
        ...(JSON.parse(captured.params) as unknown[]),
      );
      console.log(plan.map((line) => line['QUERY PLAN']).join('\n'));
    }
  } finally {
    await clean();
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
