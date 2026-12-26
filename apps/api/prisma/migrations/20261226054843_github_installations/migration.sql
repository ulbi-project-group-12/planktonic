-- The App's installations project admins were shown to reach on GitHub (UL-313); new and empty.

-- CreateTable
CREATE TABLE "github_installations" (
    "id" BIGINT NOT NULL,
    "account_id" BIGINT NOT NULL,
    "account_login" VARCHAR(100) NOT NULL,
    "account_type" VARCHAR(32) NOT NULL,
    "suspended_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "github_installations_pkey" PRIMARY KEY ("id")
);
