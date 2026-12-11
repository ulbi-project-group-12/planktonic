-- UL-363, STACK §6, ADR-0003 "what lives only in raw SQL": the full-text vector of a message.
--
-- `search_tsv` is generated from `body_text` by Postgres itself, so it can never lag behind the
-- text: a send, an edit or a soft delete (which clears `body_text`) rewrites it in the same UPDATE.
-- Adding the column computes it for every existing row, so messages sent before this migration
-- are searchable as soon as it ends (their `body_text` is the body verbatim, UL-183; the script
-- `pnpm --filter @app/api db:backfill:body-text` re-projects them without Markdown later).
--
-- One configuration, `russian`, covers both languages of a mixed message: it stems Cyrillic words
-- with the Russian Snowball stemmer and ASCII words with the English one (and drops the stop
-- words of each). The query side must use the same `to_tsvector('russian', …)` /
-- `websearch_to_tsquery('russian', …)` pair, or the GIN index is not used.
-- `coalesce` is defensive: `body_text` is NOT NULL today, and a NULL would empty the whole vector.

ALTER TABLE "messages"
  ADD COLUMN "search_tsv" tsvector
  GENERATED ALWAYS AS (to_tsvector('russian'::regconfig, coalesce("body_text", ''))) STORED;

CREATE INDEX "messages_search_tsv_idx" ON "messages" USING GIN ("search_tsv");
