-- UL-841: a thread reply has no channel `seq` (UL-242), so neither has a mention in it. Such a row
-- never matches `seq > last_read_seq`: the channel's mention counters do not count it. Dropping
-- NOT NULL changes the catalogue only; the code of the previous release never reads the column
-- into a value, it only compares it.
ALTER TABLE "mentions" ALTER COLUMN "seq" DROP NOT NULL;
