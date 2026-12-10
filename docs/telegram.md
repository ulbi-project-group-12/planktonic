# Telegram bot

The api runs a Telegram bot (grammY 1.46.0) in **webhook mode** (UL-353). Telegram posts every
update to `POST /api/telegram/webhook`; the bot answers `/start` in a private chat with a short
greeting (Russian for a Russian Telegram, English otherwise). Linking a Telegram account to a user
(`/start <token>`) arrives with UL-354, notification delivery with UL-356.

## How a webhook call is handled

1. Traefik routes `/api` to either api replica. The bot keeps no state in memory, so either one
   can take any update. Long polling (`getUpdates`) is never used: two replicas polling one bot
   would take updates from each other.
2. `TelegramWebhookGuard` compares `X-Telegram-Bot-Api-Secret-Token` with
   `TELEGRAM_WEBHOOK_SECRET` (SHA-256 digests, `crypto.timingSafeEqual`). It runs before the body
   is validated or the bot sees the update. Express has already parsed the JSON body by then,
   within its default 100 KB limit, so malformed JSON gets 400 even without a secret:
   - **404**: the bot is not configured (both variables empty);
   - **401**: the header is missing or wrong.
3. With the right secret the answer is **200**, also when the reply fails or the body has no
   `update_id`. Telegram re-sends an update for as long as the webhook answers anything but 2xx,
   so a failed update is logged and dropped rather than retried in a loop.
4. On its first update each replica fetches the bot's profile (`getMe`) once. It does not do this
   at startup, so the api boots even when Telegram is unreachable. It is one attempt, not grammY's
   `bot.init()`, which retries network errors without end. A failure drops that update and the
   next one tries again.
5. Every Bot API call is limited to 10 seconds (grammY's default is 500). A stalled
   api.telegram.org therefore fails the reply quickly instead of holding webhook requests open.

## Variables

| Variable                  | What                                                                           |
| ------------------------- | ------------------------------------------------------------------------------ |
| `TELEGRAM_BOT_TOKEN`      | The token from @BotFather, `<bot id>:<secret>`. Secret.                        |
| `TELEGRAM_WEBHOOK_SECRET` | The `secret_token` given to `setWebhook`: 32–256 of `A-Z a-z 0-9 _ -`. Secret. |

Set both or neither: the api refuses to start with only one. With both empty the bot is off and
the webhook answers 404. Generate the secret with `openssl rand -hex 32`.

Neither value reaches the log. Startup errors name the variable, never the value. pino redacts
the `x-telegram-bot-api-secret-token` header. A failed update is logged with the update id, the
Bot API method and Telegram's error code and text only, never the message or a network error's
text (the token is part of every Bot API URL). `test/telegram-webhook.e2e-spec.ts` checks this.
Do not set `DEBUG=grammy*` on a server.

## Production setup (the lead)

1. **Create the bot.** In Telegram, open @BotFather, send `/newbot`, choose the display name and a
   username ending in `bot`. BotFather replies with the token. Optionally set the description and
   the avatar with `/setdescription` and `/setuserpic`.
2. **Generate the secret:** `openssl rand -hex 32`.
3. **Set the variables** in the stack's `.env` next to `compose.prod.yml` (mode 600):

   ```dotenv
   TELEGRAM_BOT_TOKEN=<token from BotFather>
   TELEGRAM_WEBHOOK_SECRET=<output of openssl rand -hex 32>
   ```

   Then recreate the api: `docker compose up -d api`. Staging uses its own bot and its own secret.
   One bot can have only one webhook, so never share a bot between stacks.

4. **Register the webhook.** Telegram only calls HTTPS on port 443, 80, 88 or 8443 with a valid
   certificate, so the api must already be reachable at `https://<domain>/api`. The token is part
   of the URL: run this without `set -x`, from a shell whose history you trust, and never paste
   its command line into a chat or a log. It reads both values from the stack's `.env`:

   ```bash
   set -a; . ./.env; set +a
   curl -sS "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook" \
     --data-urlencode "url=https://<domain>/api/telegram/webhook" \
     --data-urlencode "secret_token=${TELEGRAM_WEBHOOK_SECRET}" \
     --data-urlencode 'allowed_updates=["message"]' \
     -d drop_pending_updates=true
   ```

   The answer is `{"ok":true,"result":true,"description":"Webhook was set"}`.

5. **Verify.**
   - `curl -sS "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getWebhookInfo"` shows the URL,
     `pending_update_count` near 0 and no `last_error_message`.
   - A forged call is refused:
     `curl -s -o /dev/null -w '%{http_code}\n' -X POST https://<domain>/api/telegram/webhook -H 'Content-Type: application/json' -d '{"update_id":1}'`
     prints `401` (`404` means the api does not see the variables).
   - Send `/start` to the bot from your own Telegram: it answers with the greeting.
   - The api log has a request line for `POST /api/telegram/webhook` with status 200 and contains
     neither the token nor the secret.

**Rotating the secret:** set the new `TELEGRAM_WEBHOOK_SECRET`, recreate the api, then run
`setWebhook` again with the new `secret_token`. Updates sent in between get 401 and Telegram
retries them. **Rotating the token** (BotFather `/revoke`): set the new token, recreate the api,
and register the webhook again with the new token.

**Removing the webhook:** `curl -sS "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/deleteWebhook"`.

## Local development

Telegram cannot reach `localhost`. Two options:

- **Tests (default):** `pnpm --filter @app/api exec vitest run test/telegram-webhook.e2e-spec.ts`
  posts `/start` updates to the controller with Telegram faked (a grammY API transformer). No bot
  or network is needed.
- **By hand:** create your own test bot with @BotFather, put its token and a secret in your
  git-ignored `.env`, expose the api through an HTTPS tunnel and register the tunnel URL with
  `setWebhook` as above. Which tunnel the team may use is not decided yet; ask the lead. Remove the
  webhook when done.
