-- UL-492: refresh tokens for native apps. A session remembers which client it was issued to (the
-- web keeps its token in a cookie, the apps get it in the body), and the token it replaced last,
-- with when, for the short retry window of a native app whose refresh response was lost.
CREATE TYPE "session_client" AS ENUM ('WEB', 'IOS', 'ANDROID');

ALTER TABLE "sessions"
  ADD COLUMN "client" "session_client" NOT NULL DEFAULT 'WEB',
  ADD COLUMN "previous_refresh_token_hash" text,
  ADD COLUMN "refresh_rotated_at" timestamptz(3);
