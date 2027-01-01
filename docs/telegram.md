# Telegram bot

The api runs a Telegram bot (grammY 1.46.0) in **webhook mode** (UL-353). Telegram posts every
update to `POST /api/telegram/webhook`; the bot answers `/start` in a private chat with a short
greeting (Russian for a Russian Telegram, English otherwise), and `/start <token>` links the chat
to a user (UL-354, below). The worker sends notifications to the linked chat
(UL-356, below).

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

## Linking a chat to a user (UL-354)

1. **Settings → Notifications → Link Telegram** calls `POST /api/users/me/telegram/link`, which
   answers `{ url: "https://t.me/<bot>?start=<token>", expiresAt }`. The token is 32 random bytes
   in base64url (43 characters, within Telegram's 64-character `start` limit). The table
   `telegram_link_tokens` keeps only its sha256. A new link deletes the user's earlier ones, and
   a link works for 10 minutes. The bot's `@username` comes from `getMe`; without a bot, or with
   Telegram unreachable, the answer is 503 `telegram.unavailable`.
2. The person opens the link. Telegram shows Start, even in a chat already started, and the bot
   receives `/start <token>`.
3. The bot redeems the token in one transaction. `DELETE … RETURNING` reads and removes the row,
   so of two `/start` with one token only the first links. The second waits on the row lock,
   finds nothing and gets "expired or already used". An expired token is deleted and refused, and
   so is a deactivated user's. Unknown, used and expired tokens all get the same reply, so
   nobody can probe which tokens exist.
4. `users.telegram_chat_id` (unique) and `telegram_linked_at` are set, and the bot names the account
   by its masked email (`a***@example.com`). A chat already linked to **another** user is never
   moved: anyone can be sent a `t.me` link, so pressing Start on someone else's link must not take
   over the victim's chat. The bot says the chat belongs to another account, which must unlink it
   first. A re-sent `/start` whose token is already spent, in a linked chat, gets "already
   linked" instead of an error. Of two users racing for one chat, the one that loses the unique
   index is refused the same way. Concurrent link requests of one user lock the user row, so
   only one token survives.
5. `GET /api/users/me/telegram` answers `{ available, linked, linkedAt }`. The settings page polls
   it while a link is open, so "linked" appears a few seconds after Start.

## Unlinking (UL-355)

- **`/stop`** in the bot unlinks the chat's user and confirms. A chat that was never linked gets
  the same answer, without an error.
- **Settings → Notifications → Unlink** calls `DELETE /api/users/me/telegram`. It is idempotent
  and answers 204. The bot then confirms in the chat in the user's language. This runs in the
  background and is best effort: a user who blocked the bot (403) just doesn't get the message.
- **Blocking the bot** sends a `my_chat_member` update with status `kicked`, which unlinks the chat
  too. Telegram sends it only if `my_chat_member` is in the webhook's `allowed_updates` (see the
  `setWebhook` command below).
- Unlinking does not touch notifications that are already queued. The delivery job
  (UL-356) reads the link again right before sending and skips the message when it is gone.

## Notification delivery (UL-356)

The **worker** sends a notification to the linked chat with `sendMessage`: plain text without markup, a
link into the app as the last line, no link preview, in the user's language. Which types, when, and what
happens after a failure is in [notifications.md](notifications.md#delivery-outside-the-app).

- A mention in a **public** channel has the author and up to 200 characters of the message. In a
  private channel, a direct message or a group it is "New mention in #channel" or "New mention in a
  direct message" with the link: no text, no author.
- The worker needs the same two variables as the api. Without them it writes no delivery.
- Specs never reach Telegram: `apps/api/test/no-telegram.setup.ts` refuses the call in every test run.
- In Do not disturb and outside working hours a message waits for the next allowed moment (UL-358,
  [rule A6](notifications.md#rules-for-every-type)).

### Answers of Telegram (UL-357)

| Telegram says                                            | What the worker does                                                                                                                              |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 200                                                      | Sent                                                                                                                                              |
| 429                                                      | No worker calls Telegram for `retry_after` seconds (5 when it names none, one hour at most). Then the message is sent. It costs none of its tries |
| 403 (blocked, deactivated), 400 `chat not found`         | The link is removed, unless it was made after the send began. Never repeated; what else waits for the person is skipped                           |
| any other 400                                            | Our message is wrong: an error in the log, never repeated, the link stays                                                                         |
| any other 4xx (401: a wrong token), no connection made   | Tried 5 times, with pauses of 5, 10, 20 and 40 seconds                                                                                            |
| 5xx, a timeout, a cut connection, an answer without JSON | It may have been sent, so it is not repeated ([at most one message](notifications.md#delivery-outside-the-app))                                   |

BullMQ alone repeats a message. grammY's `auto-retry` is not used: it would wait inside the job, and
repeat calls that may have been delivered.

A bot replaced by another one (a new token of a **different** bot) finds none of the chats, so each link
is removed with its first message. People have to start the new bot anyway.

### Pace

Telegram allows about 30 messages a second for a bot and one a second in a chat. Both limits and the
pause are kept in Redis, one for all workers:

- a `telegram.send` job starts every 40 ms at most (BullMQ's `limiter`), so 25 a second and no burst
  after a pause;
- two messages to one chat are 1.1 seconds apart (`TelegramPace`), counted from the start of the call. The
  next ones sleep for a place of their own, the oldest first, and the queue goes on with other people. Only
  a call that starts more than 1.1 seconds after its turn (a very slow database), or Redis failing at that
  moment, can bring two closer: then a 429 and its pause protect the bot;
- a pause stops the queue. A message that waited is checked again from the start before it is sent: quiet
  time, access, read or not, and its age;
- one answer pauses the bot for an hour at most. If `retry_after` was longer, the next call gets a 429
  again and learns the rest. It costs no try, and no more than the few jobs already started call at once.

The pause is the Redis key `telegram:pace:pause`; its time to live is what is left. It survives a restart
of the workers. BullMQ holds the queue for the same time with a key of its own, `bull:telegram.send:limiter`.

The replies of the bot in the api (`/start`, `/stop`, the confirmation of Unlink) do not go through this.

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

   Then recreate the api and the worker: `docker compose up -d api worker`. Staging uses its own bot and its own secret.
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
     --data-urlencode 'allowed_updates=["message","my_chat_member"]' \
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
   - In the app, **Settings → Notifications → Link Telegram**, open the link and press Start: the
     bot confirms and the page shows "Linked".
   - The api log has a request line for `POST /api/telegram/webhook` with status 200 and contains
     neither the token nor the secret.

**Rotating the secret:** set the new `TELEGRAM_WEBHOOK_SECRET`, recreate the api, then run
`setWebhook` again with the new `secret_token`. Updates sent in between get 401 and Telegram
retries them. **Rotating the token** (BotFather `/revoke`): set the new token, recreate the api
and the worker, and register the webhook again with the new token.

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
