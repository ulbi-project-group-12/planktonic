-- UL-165 release rehearsal, release/0.0 only (never merged to main).
-- Fails on the production database (`app`) and passes on CI's `app_test`, so the release run
-- shows the migration gate stopping a deploy while the previous version keeps serving.
-- The next commit on release/0.0 reverts this migration.
DO $$
BEGIN
  IF current_database() = 'app' THEN
    RAISE EXCEPTION 'UL-165 rehearsal: deliberate migration failure on database %', current_database();
  END IF;
END $$;
