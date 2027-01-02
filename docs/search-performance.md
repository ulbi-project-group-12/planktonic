# Message search performance (UL-368)

The phase 12 criterion is a search p95 under **300 ms on 50 000 messages**, with the query
served by the GIN index. This page says how to measure it and records the result.

## How to run

On a migrated development database (`pnpm db:migrate`), seeded with `pnpm db:seed`:

```bash
pnpm --filter @app/api db:seed:search-load
pnpm --filter @app/api search:measure
```

- **The seed** (`apps/api/prisma/seed-search-load.ts`):
  - It writes 50 000 messages into 10 public channels `search-load-01` … `search-load-10` of workspace `dev` / project `DEV`. The channels are uneven: the first is the busiest.
  - The texts are varied: Russian words in several forms, English words, code identifiers, some Markdown, and a few rare words. They are spread over the last year.
  - It is deterministic, and running it again rewrites only these channels.
  - `SEARCH_SEED_MESSAGES` and `SEARCH_SEED_CHANNELS` change the size.
  - It ends with `VACUUM (ANALYZE) messages`: dead rows of a re-seed go and the GIN pending lists are flushed, so the first measurement is not skewed by them.
  - A re-seed with fewer channels leaves the higher-numbered fixture channels as they were.
- **The measurement** (`apps/api/prisma/measure-search.ts`) is read-only.
  - It calls the real `SearchRepository`, so it times the SQL the API sends. Full text runs first; when the first page is empty, the trigram fallback (UL-367) runs, as in `SearchService`.
  - Thread replies are searched, as the web asks (UL-916): each reply's root is looked up by primary key. The load seed writes no replies, so that cost is not measured.
  - The reader can read every channel of the workspace, the widest access set.
  - 100 fixed queries run for the first page of 20 hits. The mix:

    | Kind             | Count |
    | ---------------- | ----- |
    | common words     | 25    |
    | other word forms | 15    |
    | rare words       | 10    |
    | two-word phrases | 20    |
    | quoted phrases   | 10    |
    | typos            | 10    |
    | identifier parts | 10    |

  - The queries run in three scenarios: no filters, one channel, and an author plus a 30-day interval (UL-364).
  - It stops if the readable channels hold fewer than 50 000 messages: the numbers would say nothing.
  - The 30-day interval ends at the newest seeded message, so it holds data whenever the run happens.
  - It prints p50, p95 and max per scenario, then `EXPLAIN (ANALYZE, BUFFERS)` of the exact SQL, captured from Prisma's query log. The plans cover a rare word through full text, a typo through the fallback, and a common word in each scenario (the common word drives p95: many rows ranked and sorted).
  - It exits with 1 if any p95 is 300 ms or more, or if the rare word does not use `messages_search_tsv_idx` or the typo does not use `messages_body_text_trgm_idx`.
  - The 100 queries are distinct, and the warm-up uses other queries.
  - It times the repository SQL only, not the HTTP request with its workspace and access lookups: those add two small indexed queries.

## Limits in the api

The search queries of one request share 3 s, after which the api stops them. One person may start 10
searches in 5 s and 30 in a minute, and all searches of a process run on 3 connections of their own
(UL-907; the values, the answers and what the 3 s leave out are in the
[api README](../apps/api/README.md)). The measurement runs without the time limit,
so a slow query shows its real time.

Whether 3 s is right for a corpus of millions of messages is not measured. A growing
`search_timeouts_total` says that people meet the limit.

## Reading the plan

- **The index is used** when the plan has a `Bitmap Index Scan on messages_search_tsv_idx` (full text) or `… on messages_body_text_trgm_idx` (fallback) under a `Bitmap Heap Scan on messages`.
- **A `Seq Scan on messages`** with the `@@` or `<%` condition as a `Filter` means the index is not used.
- **Why the index can be skipped:** the query must repeat the indexed expression exactly. Full text uses the generated column `search_tsv` with `websearch_to_tsquery('russian', …)`. Prisma's own `search` filter calls `to_tsvector` without a configuration and never uses the index.
- **A very common word** can legitimately get a sequential scan when it matches a large part of the table. That is why the full-text plan is taken for a rare word.
- **`ts_headline`** (UL-365) must run only on the page after `LIMIT`: look for it above the `Limit` node, not under the scan.

## Result

Not measured yet. These scripts were written while local Docker was off; the numbers come from the first run.

| Scenario         | p50 | p95 | max |
| ---------------- | --- | --- | --- |
| no filters       | —   | —   | —   |
| one channel      | —   | —   | —   |
| author + 30 days | —   | —   | —   |

Plans: paste the two `EXPLAIN` outputs here.

Environment of the run (record it): machine, Postgres version, and data size (`SELECT count(*) FROM messages`).

If p95 is over 300 ms, the levers to try, together with the author of UL-363:

- a channel prefilter before the text condition;
- `btree_gin` for `(channel_id, search_tsv)`;
- a partial index on live rows;
- a lower `LIMIT` for the fallback.
