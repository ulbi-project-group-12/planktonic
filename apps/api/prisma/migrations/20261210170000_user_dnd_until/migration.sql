-- UL-351: "do not disturb" for a period. Only the moment it ends is stored; null means off, and a
-- moment in the past reads as off too, so nothing has to clear the column when it expires.
ALTER TABLE "users" ADD COLUMN "dnd_until" timestamptz(3);
