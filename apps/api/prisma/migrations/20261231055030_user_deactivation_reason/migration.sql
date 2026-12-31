-- UL-565: why a platform admin closed the account. A nullable column without a default: no table
-- rewrite, and the previous version neither reads nor writes it.

-- AlterTable
ALTER TABLE "users" ADD COLUMN "deactivation_reason" TEXT;
