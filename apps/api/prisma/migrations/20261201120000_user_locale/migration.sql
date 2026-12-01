-- UL-451: the user's saved language. Nullable: accounts created before this migration have no
-- known choice, and the next sign-in fills it from the request's language.
-- AlterTable
ALTER TABLE "users" ADD COLUMN "locale" TEXT;

-- Only the languages the product speaks (packages/contracts LOCALES).
ALTER TABLE "users" ADD CONSTRAINT "users_locale_check" CHECK ("locale" IN ('en', 'ru'));
