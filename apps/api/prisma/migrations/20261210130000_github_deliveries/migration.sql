-- GitHub webhook deliveries (UL-318): one row per X-GitHub-Delivery, the dedup key of the
-- webhook route.

-- CreateEnum
CREATE TYPE "github_delivery_status" AS ENUM ('PENDING', 'DONE', 'IGNORED', 'FAILED');

-- CreateTable
CREATE TABLE "github_deliveries" (
    "delivery_id" VARCHAR(64) NOT NULL,
    "event" VARCHAR(64) NOT NULL,
    "action" VARCHAR(64),
    "installation_id" BIGINT,
    "payload" JSONB NOT NULL,
    "status" "github_delivery_status" NOT NULL DEFAULT 'PENDING',
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMPTZ(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" VARCHAR(1000),

    CONSTRAINT "github_deliveries_pkey" PRIMARY KEY ("delivery_id")
);

-- CreateIndex
CREATE INDEX "github_deliveries_status_received_at_idx" ON "github_deliveries"("status", "received_at");
