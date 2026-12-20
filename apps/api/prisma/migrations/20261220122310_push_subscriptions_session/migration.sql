-- Web push follows the session, not the user (UL-810), like the push devices of the native apps
-- (migration 20261211140000_push_devices).

-- AlterTable: NULL for rows saved before this column, and by the previous release while it still
-- runs during the deploy. Nothing is deleted or guessed here: such a row is bound the next time its
-- browser opens the app, and until then PushSubscriptionsRepository.listForUser decides whether it
-- may still be sent to.
ALTER TABLE "push_subscriptions" ADD COLUMN "session_id" UUID;

-- CreateIndex
CREATE INDEX "push_subscriptions_session_id_idx" ON "push_subscriptions"("session_id");

-- AddForeignKey
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Raw SQL below: Prisma does not express triggers (ADR-0003 "Что живёт только в raw SQL").
-- The ended session's browser loses its subscription in the transaction that ends the session,
-- whichever path ends it. Saving a subscription locks the session row while it writes, so one
-- cannot slip in after a concurrent revoke.
CREATE FUNCTION "push_subscriptions_drop_on_session_revoke"() RETURNS trigger
    LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM "push_subscriptions" WHERE "session_id" = NEW."id";
    RETURN NULL;
END;
$$;

CREATE TRIGGER "push_subscriptions_drop_on_session_revoke"
    AFTER UPDATE OF "revoked_at" ON "sessions"
    FOR EACH ROW
    WHEN (OLD."revoked_at" IS NULL AND NEW."revoked_at" IS NOT NULL)
    EXECUTE FUNCTION "push_subscriptions_drop_on_session_revoke"();
