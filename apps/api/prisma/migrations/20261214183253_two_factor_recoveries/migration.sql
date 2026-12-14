-- UL-486: delayed two-factor account recovery. At most one DRAFT/PENDING row per user (partial
-- unique index); a DRAFT is created before its notification letter is sent and cannot be completed.
-- CreateEnum
CREATE TYPE "two_factor_recovery_status" AS ENUM ('DRAFT', 'PENDING', 'SUPERSEDED', 'CANCELLED', 'COMPLETED');

-- CreateTable
CREATE TABLE "two_factor_recoveries" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "user_id" UUID NOT NULL,
    "cancel_token_hash" TEXT NOT NULL,
    "totp_generation" INTEGER NOT NULL,
    "status" "two_factor_recovery_status" NOT NULL DEFAULT 'DRAFT',
    "execute_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "activated_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),

    CONSTRAINT "two_factor_recoveries_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "two_factor_recoveries_cancel_token_hash_check"
      CHECK ("cancel_token_hash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "two_factor_recoveries_activated_check"
      CHECK (
        ("status" <> 'DRAFT' OR "activated_at" IS NULL)
        AND ("status" NOT IN ('PENDING', 'COMPLETED') OR "activated_at" IS NOT NULL)
      ),
    CONSTRAINT "two_factor_recoveries_finished_check"
      CHECK (("status" IN ('CANCELLED', 'COMPLETED')) = ("finished_at" IS NOT NULL))
);

-- CreateIndex
CREATE UNIQUE INDEX "two_factor_recoveries_cancel_token_hash_key" ON "two_factor_recoveries"("cancel_token_hash");

-- CreateIndex
CREATE INDEX "two_factor_recoveries_status_execute_at_idx" ON "two_factor_recoveries"("status", "execute_at");

-- CreateIndex
CREATE INDEX "two_factor_recoveries_user_id_status_idx" ON "two_factor_recoveries"("user_id", "status");

-- CreateIndex: at most one recovery a cancellation letter can still affect, including the short DRAFT window.
CREATE UNIQUE INDEX "two_factor_recoveries_one_active_per_user" ON "two_factor_recoveries"("user_id")
  WHERE "status" IN ('DRAFT', 'PENDING');

-- AddForeignKey
ALTER TABLE "two_factor_recoveries" ADD CONSTRAINT "two_factor_recoveries_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
