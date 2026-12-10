-- UL-550, ADR-0007 §7: support sign-in as a user, "support without content".

-- CreateEnum
CREATE TYPE "impersonation_end_reason" AS ENUM ('STOPPED', 'EXPIRED', 'DISABLED', 'PARENT_ENDED', 'USER_ENDED');

-- AlterTable
ALTER TABLE "sessions" ADD COLUMN     "impersonator_id" UUID,
ADD COLUMN     "parent_session_id" UUID,
ALTER COLUMN "refresh_token_hash" DROP NOT NULL;

-- CreateTable
CREATE TABLE "impersonations" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "admin_user_id" UUID NOT NULL,
    "target_user_id" UUID NOT NULL,
    "parent_session_id" UUID NOT NULL,
    "session_id" UUID,
    "reason" TEXT NOT NULL,
    "ticket_ref" TEXT NOT NULL,
    "handoff_hash" TEXT,
    "handoff_expires_at" TIMESTAMPTZ(3),
    "started_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "ended_at" TIMESTAMPTZ(3),
    "end_reason" "impersonation_end_reason",

    CONSTRAINT "impersonations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "impersonations_session_id_key" ON "impersonations"("session_id");

-- CreateIndex
CREATE UNIQUE INDEX "impersonations_handoff_hash_key" ON "impersonations"("handoff_hash");

-- CreateIndex
CREATE INDEX "impersonations_target_user_id_started_at_idx" ON "impersonations"("target_user_id", "started_at");

-- CreateIndex
CREATE INDEX "impersonations_ended_at_expires_at_idx" ON "impersonations"("ended_at", "expires_at");

-- CreateIndex
CREATE INDEX "sessions_parent_session_id_idx" ON "sessions"("parent_session_id");

-- AddForeignKey
ALTER TABLE "impersonations" ADD CONSTRAINT "impersonations_admin_user_id_fkey" FOREIGN KEY ("admin_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "impersonations" ADD CONSTRAINT "impersonations_target_user_id_fkey" FOREIGN KEY ("target_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "impersonations" ADD CONSTRAINT "impersonations_parent_session_id_fkey" FOREIGN KEY ("parent_session_id") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "impersonations" ADD CONSTRAINT "impersonations_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_impersonator_id_fkey" FOREIGN KEY ("impersonator_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_parent_session_id_fkey" FOREIGN KEY ("parent_session_id") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ADR-0007 §10: a session has a refresh token exactly when it is not an impersonation session, so an
-- impersonation session can never be refreshed, and every ordinary session keeps its token.
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_refresh_or_impersonation_check"
  CHECK ((impersonator_id IS NULL) = (refresh_token_hash IS NOT NULL));

-- An impersonation session hangs on the admin's own session.
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_impersonation_parent_check"
  CHECK ((impersonator_id IS NULL) = (parent_session_id IS NULL));

-- ADR-0007 §7.2: one admin, one active impersonation (a second start answers 409).
CREATE UNIQUE INDEX "impersonations_one_active_per_admin"
  ON "impersonations" ("admin_user_id") WHERE "ended_at" IS NULL;
