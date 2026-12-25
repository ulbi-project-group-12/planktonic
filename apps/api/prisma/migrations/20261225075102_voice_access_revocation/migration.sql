-- Durable voice access revocation and monotonic per-(channel, user) voice generations (UL-767,
-- ADR-0010). New tables only: the backfill reads existing membership tables with plain SELECTs
-- (no ACCESS EXCLUSIVE lock, no table rewrite) and never changes a membership row.

-- CreateTable
CREATE TABLE "voice_access_states" (
    "channel_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "generation" BIGINT NOT NULL DEFAULT 1,

    CONSTRAINT "voice_access_states_pkey" PRIMARY KEY ("channel_id","user_id")
);

-- CreateTable
CREATE TABLE "voice_access_revocations" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "channel_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "generation" BIGINT NOT NULL,
    "protocol_version" INTEGER NOT NULL,
    "job_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(3),

    CONSTRAINT "voice_access_revocations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "voice_access_revocations_job_id_key" ON "voice_access_revocations"("job_id");

-- CreateIndex: at most ONE pending revocation per (channel, user, generation). Completed rows are
-- history: a re-grant by an old API without generation rotation followed by a new removal must be
-- able to record a fresh pending revocation for the same generation number (UL-767).
CREATE UNIQUE INDEX "voice_access_revocations_pending_generation_key" ON "voice_access_revocations"("channel_id", "user_id", "generation") WHERE "completed_at" IS NULL;

-- CreateIndex
CREATE INDEX "voice_access_revocations_pending_idx" ON "voice_access_revocations"("created_at", "id") WHERE "completed_at" IS NULL;

-- AddForeignKey
ALTER TABLE "voice_access_states" ADD CONSTRAINT "voice_access_states_channel_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "channels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "voice_access_states" ADD CONSTRAINT "voice_access_states_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "voice_access_revocations" ADD CONSTRAINT "voice_access_revocations_channel_id_user_id_fkey" FOREIGN KEY ("channel_id", "user_id") REFERENCES "voice_access_states"("channel_id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddCheckConstraints
ALTER TABLE "voice_access_states" ADD CONSTRAINT "voice_access_states_generation_check" CHECK ("generation" >= 1);
ALTER TABLE "voice_access_revocations" ADD CONSTRAINT "voice_access_revocations_generation_check" CHECK ("generation" >= 1);
ALTER TABLE "voice_access_revocations" ADD CONSTRAINT "voice_access_revocations_protocol_version_check" CHECK ("protocol_version" IN (1, 2));

-- Backfill: generation 1 for every pair that may read a channel now (the same ACL facts as
-- AccessService.canReadChannelFacts plus an active account). States for pairs added later or by an
-- older api are created lazily with generation 1 on their first token or removal.
INSERT INTO "voice_access_states" ("channel_id", "user_id", "generation")
SELECT c.id, u.id, 1
FROM channels c
JOIN users u ON u.deactivated_at IS NULL
JOIN workspace_members wm ON wm.workspace_id = c.workspace_id AND wm.user_id = u.id
JOIN project_members pm ON pm.project_id = c.project_id AND pm.user_id = u.id
WHERE c.type = 'PUBLIC' AND c.project_id IS NOT NULL
ON CONFLICT ("channel_id", "user_id") DO NOTHING;

INSERT INTO "voice_access_states" ("channel_id", "user_id", "generation")
SELECT c.id, u.id, 1
FROM channels c
JOIN users u ON u.deactivated_at IS NULL
JOIN workspace_members wm ON wm.workspace_id = c.workspace_id AND wm.user_id = u.id
JOIN project_members pm ON pm.project_id = c.project_id AND pm.user_id = u.id
JOIN channel_members cm ON cm.channel_id = c.id AND cm.user_id = u.id
WHERE c.type = 'PRIVATE' AND c.project_id IS NOT NULL
ON CONFLICT ("channel_id", "user_id") DO NOTHING;

INSERT INTO "voice_access_states" ("channel_id", "user_id", "generation")
SELECT c.id, u.id, 1
FROM channels c
JOIN users u ON u.deactivated_at IS NULL
JOIN workspace_members wm ON wm.workspace_id = c.workspace_id AND wm.user_id = u.id
JOIN channel_members cm ON cm.channel_id = c.id AND cm.user_id = u.id
WHERE c.type IN ('DM', 'GROUP')
ON CONFLICT ("channel_id", "user_id") DO NOTHING;
