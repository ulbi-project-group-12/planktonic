-- UL-367, STACK §6: the trigram fallback of message search, for typos (`деплй`) and parts of
-- identifiers (`ConnectionStore` in `useConnectionStore`) that full-text search does not find.
--
-- `pg_trgm` ships with Postgres (contrib, in the pgvector image too). The GIN index with
-- `gin_trgm_ops` serves `<%` (word_similarity), `%`, `LIKE`/`ILIKE` and regular expressions on
-- `body_text`; GIN rather than GiST because the query filters by the operator and ranks only the
-- matches, it never needs `ORDER BY <->` over the whole table.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX "messages_body_text_trgm_idx" ON "messages" USING GIN ("body_text" gin_trgm_ops);
