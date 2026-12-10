-- Platform audit journal (UL-542, ADR-0007 §6). Append-only: see the trigger at the end.

-- CreateEnum
CREATE TYPE "audit_actor_kind" AS ENUM ('USER', 'CLI', 'SYSTEM');

-- CreateTable
CREATE TABLE "audit_log" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "actor_kind" "audit_actor_kind" NOT NULL,
    "actor_user_id" UUID,
    "subject_user_id" UUID,
    "impersonation_id" UUID,
    "session_id" UUID,
    "action" TEXT NOT NULL,
    "target_type" TEXT,
    "target_id" TEXT,
    "before" JSONB,
    "after" JSONB,
    "reason" TEXT,
    "request_id" TEXT,
    "ip" INET,
    "user_agent" TEXT,
    "meta" JSONB,

    CONSTRAINT "audit_log_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "audit_log_created_at_idx" ON "audit_log"("created_at");

-- CreateIndex
CREATE INDEX "audit_log_actor_user_id_created_at_idx" ON "audit_log"("actor_user_id", "created_at");

-- CreateIndex
CREATE INDEX "audit_log_action_created_at_idx" ON "audit_log"("action", "created_at");

-- CreateIndex
CREATE INDEX "audit_log_target_type_target_id_created_at_idx" ON "audit_log"("target_type", "target_id", "created_at");

-- Raw SQL below: Prisma does not express CHECK constraints or triggers, and `prisma migrate dev`
-- does not diff them, so they live only here (ADR-0003 "Что живёт только в raw SQL").

-- A USER row names the person acting (the real admin, even inside an impersonation session);
-- CLI and SYSTEM rows name nobody.
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_actor_check"
    CHECK (("actor_kind" = 'USER') = ("actor_user_id" IS NOT NULL));

-- Dotted lower-case names (`settings.update`, `platform_role.grant`), so filters stay exact.
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_action_check"
    CHECK ("action" ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$');

-- Append-only in the database, not only in code (ADR-0007 §6): any UPDATE or DELETE of a row
-- fails, whoever sends it. TRUNCATE is not a row operation and is not blocked: the integration
-- stand empties every table with it between tests. Removing old rows by the retention period
-- (env, ADR-0007 §6) is a later ticket and changes this function in its own migration.
CREATE FUNCTION "audit_log_append_only"() RETURNS trigger
    LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'audit_log is append-only: % is not allowed', TG_OP
        USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER "audit_log_append_only"
    BEFORE UPDATE OR DELETE ON "audit_log"
    FOR EACH ROW EXECUTE FUNCTION "audit_log_append_only"();
