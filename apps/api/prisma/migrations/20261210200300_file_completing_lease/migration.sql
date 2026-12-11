-- UL-261: the lease of the `complete` call checking a file. A call claims it with a conditional
-- UPDATE, so only one call at a time copies the upload to the served key and checks it, and its
-- settle applies only while the lease is still its own. No transaction stays open meanwhile.
ALTER TABLE "files" ADD COLUMN "completing_until" TIMESTAMPTZ(3);
