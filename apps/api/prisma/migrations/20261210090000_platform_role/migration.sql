-- ADR-0007 §1: the platform role lives on the user; NULL is an ordinary user.
CREATE TYPE "platform_role" AS ENUM ('PLATFORM_ADMIN');

ALTER TABLE "users"
  ADD COLUMN "platform_role" "platform_role";
