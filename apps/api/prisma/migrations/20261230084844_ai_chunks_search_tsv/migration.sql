-- UL-394: the full-text vector of a chunk, for the text branch of the AI search.
--
-- Generated from `content` by Postgres itself, so the indexer does not write it: a worker of the
-- version before this one keeps working on the new table, and so does it after a rollback. The query
-- side must use the same configuration, `russian` (it stems Cyrillic and ASCII words, see
-- 20261210120000_message_search_tsv), or its words do not match the stored ones.
--
-- Adding a stored column rewrites the table and locks it meanwhile: an edit or a deletion of a
-- message, a run of the indexer and a search wait; sending does not. The table is small: about one
-- row for every ten messages of a named channel.

ALTER TABLE "ai_chunks"
  ADD COLUMN "search_tsv" tsvector
  GENERATED ALWAYS AS (to_tsvector('russian'::regconfig, "content")) STORED;

CREATE INDEX "ai_chunks_search_tsv_idx" ON "ai_chunks" USING GIN ("search_tsv");
