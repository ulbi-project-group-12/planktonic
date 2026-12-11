-- Outbox for reliable side effects (UL-256, ADR-0003, STACK §4.3).

-- CreateTable
CREATE TABLE "outbox" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMPTZ(3),

    CONSTRAINT "outbox_pkey" PRIMARY KEY ("id")
);

-- Raw SQL (ADR-0003): only the rows the relay still has to move are indexed, so the index stays
-- small however many processed rows the table keeps. The relay reads them oldest first.
CREATE INDEX "outbox_unprocessed_idx" ON "outbox" ("created_at", "id") WHERE "processed_at" IS NULL;
