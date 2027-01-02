import { existsSync } from 'node:fs';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client.js';
import type { PrismaService } from '../src/core/prisma/prisma.service.js';
import { SEARCH_LIMITS } from '../src/core/prisma/search-limits.js';
import type { SearchPrismaService } from '../src/core/prisma/search-prisma.service.js';
import { mayReadEnvFile, ROOT_ENV_FILE } from '../src/core/config/env-file.js';
import { SearchBudget } from '../src/modules/search/search-budget.js';
import {
  type MessageHitRow,
  type MessageSearch,
  SearchRepository,
  WORD_SIMILARITY_THRESHOLD,
} from '../src/modules/search/search.repository.js';
import {
  EXPLAINED_QUERIES,
  measuredQueries,
  searchLoadChannel,
  WARMUP_QUERIES,
} from './fixtures/search-load-corpus.js';
import { MEMBER_USER_ID, WORKSPACE_ID } from './seed-ids.js';

// Search speed measurement (UL-368): `pnpm --filter @app/api search:measure` after
// `pnpm --filter @app/api db:seed:search-load`. Read-only.
//
// It calls the real `SearchRepository`, so it measures the very SQL the API sends: the full-text
// query, and the trigram fallback when full text finds nothing (as `SearchService` does). Each of
// the 100 queries of `measuredQueries()` runs in three scenarios — no filters, one channel, an
// author and a 30-day interval — for the first page of 20 hits. It prints p50/p95/max per
// scenario, then `EXPLAIN (ANALYZE, BUFFERS)` of one full-text and one fallback query, captured from
// Prisma's query log, and says whether the GIN indexes are used.
//
// Exit code 1 when a scenario's p95 is 300 ms or more, or an index is not used, so it can gate.

if (mayReadEnvFile() && process.env.DATABASE_URL === undefined && existsSync(ROOT_ENV_FILE)) {
  process.loadEnvFile(ROOT_ENV_FILE);
}

const connectionString = process.env.DATABASE_URL;
if (connectionString === undefined) {
  throw new Error('DATABASE_URL is not set');
}

const P95_LIMIT_MS = 300;
const PAGE = 20;
/** The corpus must be at least the ticket's size, or the numbers say nothing. */
const MIN_MESSAGES = 50_000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Same rule as `SearchService`: the fallback needs three letters or digits. */
const hasTrigrams = (text: string) => (text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 3;

interface CapturedQuery {
  sql: string;
  params: string;
}

function percentile(sorted: readonly number[], p: number): number {
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)] ?? Number.NaN;
}

async function main(): Promise<void> {
  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString }),
    log: [{ emit: 'event', level: 'query' }],
  });
  const log: CapturedQuery[] = [];
  prisma.$on('query', (event) => {
    log.push({ sql: event.query, params: event.params });
  });
  // The repository needs only the client's query methods; PrismaService adds lifecycle hooks.
  // One client for both pools: this script runs one search at a time.
  const repository = new SearchRepository(
    prisma as unknown as PrismaService,
    prisma as unknown as SearchPrismaService,
    SEARCH_LIMITS,
  );
  // Without the api's time limit (UL-907): a slow search is measured, not cut off.
  const unlimited = (): SearchBudget => new SearchBudget({ budgetMs: 10 * 60_000, minStepMs: 0 });

  try {
    // A reader of every channel of the workspace: the widest readable set, the slowest case.
    const channels = await prisma.channel.findMany({
      where: { workspaceId: WORKSPACE_ID },
      select: { id: true },
    });
    const readableChannelIds = channels.map((channel) => channel.id);
    const busiest = searchLoadChannel(1).id;
    const messageCount = await prisma.message.count({
      where: { channelId: { in: readableChannelIds }, deletedAt: null },
    });
    const newest = await prisma.message.aggregate({
      where: { channelId: busiest, deletedAt: null },
      _max: { createdAt: true },
    });
    console.log(
      `Corpus: ${String(messageCount)} live messages in ${String(readableChannelIds.length)} readable channels`,
    );
    // Without the seeded corpus the scenarios find nothing and pass for the wrong reason.
    const until = newest._max.createdAt;
    if (messageCount < MIN_MESSAGES || until === null) {
      throw new Error(
        `Expected at least ${String(MIN_MESSAGES)} messages and channel search-load-01: ` +
          'run `pnpm --filter @app/api db:seed:search-load` first',
      );
    }

    // The 30-day window ends at the newest seeded message, not at the time of the run: the seed
    // dates its messages relative to the day it ran.
    const scenarios: { name: string; filters: Partial<MessageSearch> }[] = [
      { name: 'no filters', filters: {} },
      { name: 'one channel', filters: { readableChannelIds: [busiest] } },
      {
        name: 'author + 30 days',
        filters: {
          authorId: MEMBER_USER_ID,
          from: new Date(until.getTime() - 30 * DAY_MS),
          // Half-open: one millisecond past the newest message keeps it in.
          to: new Date(until.getTime() + 1),
        },
      },
    ];

    /** One search as the service runs it: full text, then the fallback on an empty first page. */
    const run = async (q: string, filters: Partial<MessageSearch>): Promise<MessageHitRow[]> => {
      const search: MessageSearch = {
        readableChannelIds,
        text: q,
        replies: true,
        withoutPullRequests: false,
        after: null,
        take: PAGE + 1,
        ...filters,
      };
      const rows = await repository.searchMessages(search, unlimited());
      if (rows.length > 0 || !hasTrigrams(q)) return rows;
      return repository.searchMessagesBySimilarity(search, unlimited());
    };

    const queries = measuredQueries();
    for (const q of WARMUP_QUERIES) await run(q, {});

    let failed = false;
    for (const scenario of scenarios) {
      const times: number[] = [];
      let empty = 0;
      for (const { q } of queries) {
        const started = performance.now();
        const rows = await run(q, scenario.filters);
        times.push(performance.now() - started);
        if (rows.length === 0) empty++;
      }
      times.sort((a, b) => a - b);
      const p95 = percentile(times, 95);
      if (p95 >= P95_LIMIT_MS) failed = true;
      console.log(
        `${scenario.name.padEnd(18)} p50 ${percentile(times, 50).toFixed(1)} ms, ` +
          `p95 ${p95.toFixed(1)} ms, max ${(times.at(-1) ?? 0).toFixed(1)} ms ` +
          `(${String(queries.length)} queries, ${String(empty)} with no hits)` +
          (p95 >= P95_LIMIT_MS ? `  <-- p95 not under ${String(P95_LIMIT_MS)} ms` : ''),
      );
    }

    // The plans. Gated: a rare word must use the full-text index and a typo the trigram index.
    // Printed only: a common word (what drives p95) in each scenario, where the planner weighs the
    // GIN condition against the access, channel, author and date conditions.
    const plans: {
      label: string;
      q: string;
      filters: Partial<MessageSearch>;
      index: string | null;
      fallback: boolean;
    }[] = [
      {
        label: 'rare word, full text',
        q: EXPLAINED_QUERIES.rare,
        filters: {},
        index: 'messages_search_tsv_idx',
        fallback: false,
      },
      {
        label: 'typo, fallback',
        q: EXPLAINED_QUERIES.fallback,
        filters: {},
        index: 'messages_body_text_trgm_idx',
        fallback: true,
      },
      ...scenarios.map((scenario) => ({
        label: `common word, full text, ${scenario.name}`,
        q: EXPLAINED_QUERIES.common,
        filters: scenario.filters,
        index: null,
        fallback: false,
      })),
    ];
    for (const plan of plans) {
      log.length = 0;
      const search: MessageSearch = {
        readableChannelIds,
        text: plan.q,
        replies: true,
        withoutPullRequests: false,
        after: null,
        take: PAGE + 1,
        ...plan.filters,
      };
      if (plan.fallback) await repository.searchMessagesBySimilarity(search, unlimited());
      else await repository.searchMessages(search, unlimited());
      const captured = log.find((entry) => entry.sql.includes('WITH hit AS'));
      if (!captured) {
        console.log(
          `\n${plan.label}: the query was not captured from the log; EXPLAIN it by hand.`,
        );
        failed = true;
        continue;
      }
      const params = JSON.parse(captured.params) as unknown[];
      const lines = await prisma.$transaction(async (tx) => {
        // The fallback runs with its own threshold (`SearchRepository`); the plan must too.
        if (plan.fallback) {
          await tx.$queryRaw`
            SELECT set_config('pg_trgm.word_similarity_threshold', ${WORD_SIMILARITY_THRESHOLD}, true)`;
        }
        return tx.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(
          `EXPLAIN (ANALYZE, BUFFERS) ${captured.sql}`,
          ...params,
        );
      });
      const text = lines.map((line) => line['QUERY PLAN']).join('\n');
      console.log(`\n=== EXPLAIN ${plan.label} (q = ${plan.q}) ===\n${text}`);
      if (plan.index !== null) {
        const used = text.includes(plan.index);
        if (!used) failed = true;
        console.log(`${plan.index}: ${used ? 'used' : 'NOT USED'}`);
      }
    }

    process.exitCode = failed ? 1 : 0;
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
