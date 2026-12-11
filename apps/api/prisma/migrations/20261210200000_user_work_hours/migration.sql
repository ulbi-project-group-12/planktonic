-- UL-352: working hours in the user's own time zone. Wall time only ({ days, start, end }); the
-- zone is users.tz. Null means "always allowed".
ALTER TABLE "users" ADD COLUMN "work_hours" jsonb;
