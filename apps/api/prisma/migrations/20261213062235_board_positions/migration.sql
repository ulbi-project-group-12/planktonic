-- UL-293: board order. `position` is a fractional-indexing key (the `fractional-indexing`
-- package); keys compare byte-wise, which the default collation would not do (ADR-0003), so the
-- column collates as "C" like `checklist_items.position`.

ALTER TABLE "board_columns" ADD COLUMN "position" TEXT COLLATE "C";
ALTER TABLE "tasks" ADD COLUMN "position" TEXT COLLATE "C";

-- The n-th key (0-based) that `generateKeyBetween(previous, null)` hands out from an empty list:
-- a0..az, b00..bzz, c000..czzz. A backfilled list is then exactly what appending one row at a
-- time would have produced, and the api's next append continues it. Past c-keys (242,234 rows in
-- one column) it returns NULL and SET NOT NULL below stops the migration loudly.
CREATE FUNCTION pg_temp.board_position_key(n BIGINT) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN n < 62 THEN 'a' || substr(d, (n + 1)::int, 1)
    WHEN n < 3906 THEN 'b'
      || substr(d, ((n - 62) / 62 + 1)::int, 1)
      || substr(d, ((n - 62) % 62 + 1)::int, 1)
    WHEN n < 242234 THEN 'c'
      || substr(d, ((n - 3906) / 3844 + 1)::int, 1)
      || substr(d, ((n - 3906) / 62 % 62 + 1)::int, 1)
      || substr(d, ((n - 3906) % 62 + 1)::int, 1)
  END
  FROM (SELECT '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'::text AS d) digits
$$;

-- Columns in the base order: the category enum is declared TODO, IN_PROGRESS, REVIEW, DONE; the
-- uuidv7 id (creation time) orders columns of one category. Four base columns get a0..a3, the
-- same keys `BASE_BOARD_COLUMNS` gives a new project.
UPDATE "board_columns" c
SET "position" = pg_temp.board_position_key(o.n)
FROM (
  SELECT "id", row_number() OVER (PARTITION BY "project_id" ORDER BY "category", "id") - 1 AS n
  FROM "board_columns"
) o
WHERE c."id" = o."id";

-- Tasks of each column by their project-local number.
UPDATE "tasks" t
SET "position" = pg_temp.board_position_key(o.n)
FROM (
  SELECT "id", row_number() OVER (PARTITION BY "column_id" ORDER BY "number") - 1 AS n
  FROM "tasks"
) o
WHERE t."id" = o."id";

DROP FUNCTION pg_temp.board_position_key(BIGINT);

-- Expand/contract guard (docs/prod-compose.md, "Rollback"): the previous release does not know
-- `position`, yet it keeps running during the rolling deploy and again after a rollback. Its
-- inserts leave the key empty, and its status change keeps the key of the old column. These
-- triggers then put the row at the end of its column, so the old release neither fails on
-- NOT NULL nor collides on the unique index. The api of this release always writes the key
-- itself and never fires them. A later contract migration drops them once no running release
-- predates UL-293; UL-295 (moving cards) must drop the UPDATE one before it writes keys,
-- because a move that happens to keep its key would be sent to the end.
--
-- "After the last key" is the last key plus one more fraction digit: 'V' is not '0', so the
-- result is a valid key, and a key is greater than every key it is a prefix of. Before it reads
-- the last key, each guard takes the same lock the current release appends under: the parent
-- row FOR NO KEY UPDATE (the column for a task, the project for a column). So old and new
-- writers to one column wait for each other instead of picking the same key. Two old moves into
-- one column at the same instant both hold the column FOR SHARE and may deadlock on the
-- upgrade; Postgres aborts one of them, the same 500 the old release could answer there.
CREATE FUNCTION "board_columns_fill_position"() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
  last_key TEXT;
BEGIN
  PERFORM 1 FROM "projects" WHERE "id" = NEW."project_id" FOR NO KEY UPDATE;
  SELECT max("position") INTO last_key FROM "board_columns" WHERE "project_id" = NEW."project_id";
  NEW."position" := CASE WHEN last_key IS NULL THEN 'a0' ELSE last_key || 'V' END;
  RETURN NEW;
END
$$;

CREATE TRIGGER "board_columns_fill_position"
BEFORE INSERT ON "board_columns"
FOR EACH ROW WHEN (NEW."position" IS NULL)
EXECUTE FUNCTION "board_columns_fill_position"();

CREATE FUNCTION "tasks_fill_position"() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
  last_key TEXT;
BEGIN
  PERFORM 1 FROM "board_columns" WHERE "id" = NEW."column_id" FOR NO KEY UPDATE;
  SELECT max("position") INTO last_key FROM "tasks"
  WHERE "column_id" = NEW."column_id" AND "id" <> NEW."id";
  NEW."position" := CASE WHEN last_key IS NULL THEN 'a0' ELSE last_key || 'V' END;
  RETURN NEW;
END
$$;

CREATE TRIGGER "tasks_fill_position_on_insert"
BEFORE INSERT ON "tasks"
FOR EACH ROW WHEN (NEW."position" IS NULL)
EXECUTE FUNCTION "tasks_fill_position"();

CREATE TRIGGER "tasks_fill_position_on_move"
BEFORE UPDATE OF "column_id" ON "tasks"
FOR EACH ROW WHEN (
  NEW."column_id" IS DISTINCT FROM OLD."column_id"
  AND NEW."position" IS NOT DISTINCT FROM OLD."position"
)
EXECUTE FUNCTION "tasks_fill_position"();

ALTER TABLE "board_columns" ALTER COLUMN "position" SET NOT NULL;
ALTER TABLE "tasks" ALTER COLUMN "position" SET NOT NULL;

-- The unique key is both the order and the collision guard (UL-295). It leads with the parent
-- id, so it also serves every lookup the plain parent indexes did.
DROP INDEX "board_columns_project_id_idx";
CREATE UNIQUE INDEX "board_columns_project_id_position_key" ON "board_columns"("project_id", "position");

DROP INDEX "tasks_column_id_idx";
CREATE UNIQUE INDEX "tasks_column_id_position_key" ON "tasks"("column_id", "position");
