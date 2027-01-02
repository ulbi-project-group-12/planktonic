# Browser e2e tests

This package runs the real Next.js app and NestJS api in Chromium against Postgres and Redis (the
main scenarios also in WebKit and Firefox, see "Other engines").
Keep e2e checks few and user-centered; narrower checks belong in the package that owns them.

## Run locally

Install the browser once, then run the harness:

```bash
pnpm install --frozen-lockfile
pnpm --filter @app/e2e exec playwright install chromium
pnpm e2e
```

Playwright keeps its browsers in one cache shared by every project on the machine
(`~/Library/Caches/ms-playwright` on macOS, `~/.cache/ms-playwright` on Linux). `playwright install`
can delete from it browser builds it considers unused, including one another project's Playwright
version still needs; if that project then cannot find its browser, run its own
`playwright install` again. To keep this
project's browsers apart, set `PLAYWRIGHT_BROWSERS_PATH` to a directory of your own for both the
install and the run.

`pnpm e2e` is safe to run beside a normal development setup. It:

- starts the compose services when they are not already running (never with `-v`, so no volume is
  deleted);
- uses a separate database `app_e2e`, Redis logical database `2`, web port `3100` and api port
  `3101` by default;
- applies migrations and runs the dev seed;
- pins the api to `MAIL_TRANSPORT=smtp` against the loopback Mailpit of compose (SMTP on 51025),
  so a mail key in your `.env` never sends a real letter, and tests read the letters back through
  the Mailpit API on 58025 (`support/mailpit.ts`);
- starts the api, its worker and the web server (`next dev`, or the built app, see below) through
  Playwright's `webServer` management and stops them after the run.

CI runs the tests against the built web app (`E2E_WEB=build`), so no test waits for a page to
compile. `E2E_WEB=build pnpm e2e` does the same here: it builds `apps/web` first (about a minute,
no hot reload), proxies `/api` and `/socket.io` to the stand's api with `E2E_API_PROXY`, a switch
for this build only, and starts the standalone server, as the web image does. Do not combine it
with `E2E_REUSE_SERVERS=true`: the run would rebuild the app under the server you left running.

If a default port is taken, set `E2E_WEB_PORT` / `E2E_API_PORT`; the run fails fast instead of
testing whatever already listens there. `E2E_REUSE_SERVERS=true` reuses api and web servers you
started yourself on those ports (faster iterations while writing a test). Start that api with a
`GOOGLE_OAUTH_WEB_CLIENT_ID` (any value) and without Apple: `tests/login-press.spec.ts` needs one
sign-in provider on and one off. Start the web server with `API_PORT` set to that api's port (`3101`
by default), or it calls the api on `3001`.

Repeat runs must pass: the harness never drops or truncates the database, and tests generate
unique data. Override the `E2E_*` connection variables only for a deliberate custom stand, never
for a shared or production database: the run refuses a non-loopback Postgres or Redis host unless
`E2E_ALLOW_NONLOCAL=true`.

Playwright 1.65 supports current Linux distributions. On an old distribution that its Chromium
build no longer supports, run the tests on a supported development machine or in the CI job rather
than pinning a different Playwright version.

## Other engines: WebKit and Firefox (UL-743)

`playwright.browsers.config.ts` runs four specs, and only these, in WebKit and in Firefox:
`auth-flow.spec.ts` (sign-in), `sign-out-push.spec.ts`, `message-send.spec.ts` and
`task-card.spec.ts`. A new spec joins only when it is added to the list in that file.

```bash
pnpm --filter @app/e2e exec playwright install webkit firefox   # once per machine
pnpm e2e:browsers                                               # both engines
pnpm e2e:browsers --project=webkit                              # one of them
```

Each engine signs the seeded member in with its own `setup-webkit` / `setup-firefox` project. The
stand differs from `pnpm e2e` in one way: Google sign-in is off, because the flag that keeps the
page from loading Google's script (`--host-resolver-rules`) exists only in Chromium. The service
worker runs as it does for users, except in the two tests of `message-send.spec.ts` that drop a
request with `page.route`: in WebKit the requests of a page that a worker controls pass by it, so
those two block the worker there, and check that their route took the request. Not tested, then: a
send that fails while the worker controls the page in WebKit.

In CI this is the workflow `e2e-browsers` (`.github/workflows/e2e-browsers.yml`): on every push to
`main`, nightly and by hand, not on pull requests. It is not a required check, and it is apart from
`ci.yml` so that a red or slow run holds up neither a merge nor the deploy to staging. A failed leg
uploads `playwright-browsers-artifacts-webkit` or `-firefox`.

Not covered: the CPU-throttled time budget of `message-send.spec.ts` (Chromium only, skipped in the
other engines). WebKit from Playwright is close to Safari but is not Safari: passkey sign-in,
push notifications, and sign-out with notifications allowed (on a Mac and on an iPhone) are checked
by hand.

## Voice rooms (UL-740)

`tests/voice-room.voice.spec.ts` covers a channel's voice room with two people: they see each other,
a muted microphone and a leave reach the other one, and someone outside the channel cannot enter.
It checks the lists, not the sound. It needs a LiveKit server, so it has a config of its own,
`playwright.voice.config.ts` (a fake microphone, no permission prompt), and `pnpm e2e` leaves it
out. Locally, start the media server as in "Voice (LiveKit)" of
[docs/prod-compose.md](../docs/prod-compose.md) (the laptop override), give the four `LIVEKIT_*`
variables of that server to the run (`LIVEKIT_URL=ws://127.0.0.1:7880`) and:

```bash
pnpm e2e:voice
```

In CI this is the workflow `e2e-voice` (`.github/workflows/e2e-voice.yml`): on every push to
`main`, nightly and by hand, not on pull requests, and not a required check. It starts one
`livekit-server --dev` with a test key pair. A failed run uploads `playwright-voice-artifacts`
with the report, traces and the LiveKit log.

## Screenshot tests (UL-744)

`visual/visual.spec.ts` shoots the key screens in the built Storybook, light and dark, and compares
them with the pictures in `visual/__screenshots__`: the message feed (also on a phone), a message
row, the sidebar, the board, a board card, sign-in and the task card. They need no api and no
database: every answer comes from the story's mocks. The list of screens is in the spec, by hand.
The same file also checks, without pictures, that the task card does not scroll sideways at 320 px.

In CI this is the workflow `visual`, run by pull requests that touch `apps/web`, `packages/config`,
`packages/contracts`, the lockfile or the tests themselves, and by pushes to `main` that touch the
same paths. It is **not a required check**: a red run does not block a merge, but look before you
merge. The artifact `visual-diff` has the expected picture, the actual one and the difference.

The tests run on Linux only and are skipped elsewhere, because other systems draw fonts
differently. So baselines are never made on your machine:

1. Start the workflow with "update": `gh workflow run visual.yml --ref <branch> -f update=true`.
2. Download the pictures into an empty folder: `gh run download <run id> -n visual-baselines -D <folder>`.
3. Copy the ones that changed into `e2e/visual/__screenshots__/` and commit them in the same pull
   request. The workflow itself commits nothing.

A picture differs when more than 30 pixels do (`threshold: 0.05`): do not raise the limit for all
pictures because one of them is noisy, find the reason.

Update them when a change is meant to alter a screen, after a Playwright upgrade, or after a change
of the runner image (monospace text uses a system font). The author looks at every changed picture
(right screen and theme, no error or skeleton, the app's font, no real person's data), and so does
the reviewer: GitHub shows old and new side by side.

On Linux, after `pnpm --filter @app/web build-storybook`: `pnpm --filter @app/e2e test:visual`.

## Seed users

The dev seed creates two users with obviously dev-only credentials. They exist only for local
and throwaway CI databases:

| User   | Email                  | Password              | Role in workspace `dev` |
| ------ | ---------------------- | --------------------- | ----------------------- |
| Owner  | `owner@users.invalid`  | `owner-dev-password`  | owner                   |
| Member | `member@users.invalid` | `member-dev-password` | member                  |

These are the UL-156 seed users (`apps/api/prisma/seed.ts`); `support/seed-users.ts` mirrors them.

`auth.setup.ts` signs in as the member. Use these accounts as stable entry points, not as objects
of destructive changes: a later test must still be able to sign in as them.

## What is covered now

`tests/auth-flow.spec.ts` covers the first end-to-end contract:

```text
register -> sign in -> land on a page behind the session gate -> sign out
```

`tests/email-sign-in.spec.ts` covers passwordless sign-in (UL-458): it requests the letter through
the form, reads it back from Mailpit (`signInLinkOf` / `signInCodeOf` in `support/mailpit.ts`,
which poll the Mailpit API with an explicit 15 s timeout instead of sleeping) and signs in once by
the link and once by the code.

`tests/russian-locale.ru.spec.ts` runs in its own project, `chromium-ru`, whose browser asks for
Russian (`locale: 'ru-RU'`): it signs up and in and walks workspace creation, the workspace, the
workspace list and the profile with names from `apps/web/messages/ru`, then switches the language
in the header and checks that the choice is saved in the profile, survives a reload and follows
the account into a fresh browser (UL-467). Files named `*.ru.spec.ts` run only in that project.

`tests/file-access.spec.ts` covers who may download a file of a private channel (UL-273), over the
api with both seed users: someone outside the channel gets 403, a member removed from it gets 403
on a new download request, and a link past its lifetime serves nothing. `scripts/e2e.mjs` sets
`FILE_DOWNLOAD_URL_TTL_SECONDS=5` for the stand, so the last case waits seconds, not two minutes.

`tests/unread-messages.spec.ts` covers messages skipped by a jump (UL-788): they stay unread after
"Back to latest messages" and a reload, "Mark all read" in one tab reaches the others live, and
messages that arrive while the tab is away and never reach the screen stay unread. The second a
message must stay on screen is moved with `page.clock`, not waited for. In a channel longer than one
page, a reader at the end sees each message that arrives.

`tests/account-switch.spec.ts` covers two tabs of one browser (UL-804): the owner signs in in the
second one while the member's channel is open in the first. A message sent from the first tab gets
a 401 from a route, the refresh brings the owner's token, and the tab opens the workspace list as
the owner, once, without repeating the message.

`tests/unsent-messages.spec.ts` covers the same two tabs when a message could not be sent (UL-808):
the owner opens the channel in the second one, does not see the member's unsent message, and the
member still has it, with Retry, after the first tab loads again. When the member's session ends in
both tabs (UL-837), signing in in one of them brings back the unsent messages of both, once each. When
the member leaves a private channel after the warning (UL-1021), its unsent message is deleted: after a
new invitation neither that tab, loaded again, nor a second one shows it.

`tests/sign-out-other-tab.spec.ts` covers a sign-out in one of two tabs (UL-839): the other tab goes
to the login screen by itself, an answer to the member's request that arrives only then leaves no
toast, name or language behind, and the owner who signs in there sees nothing of the member.

`tests/sign-out-push.spec.ts` covers a sign-out while the browser's push service does not answer
(UL-1078): the logout goes out before the push service is asked and the session has ended, and a late
answer does not take the push subscription of whoever has signed in in another tab meanwhile. The
page's `navigator.serviceWorker` and `Notification` are replaced by a stub: a test browser has no real
push subscription, so real push stays a check by hand.

`tests/late-reply-answer.spec.ts` covers a sign-out while a thread reply waits for its answer
(UL-897): the stored copy of the reply goes with its author, and the owner, who then signs in in the
same tab and opens the same thread, does not get the answer that comes only then.

`tests/task-drafts-sign-out.spec.ts` covers a sign-out in another tab while tasks are created from
the assistant's drafts (UL-410): the tasks after the one on its way are not sent, and the owner, who
then signs in in the same tab, gets drafts of their own. The stand shows the AI features
(`AI_PANEL_ENABLED=true` for its web server) but has no provider, so the test answers for the
assistant with a route. A web server reused by `E2E_REUSE_SERVERS` needs that variable too.

`tests/offline-dialog.spec.ts` covers a window confirmed without a network (UL-843): leaving a channel
shows an error at once, Cancel closes the window, and no request to leave goes out when the network
is back: the member is still in the channel after a reload.

`tests/session-refresh-outage.spec.ts` covers two tabs of one account whose access tokens ran out
while the refresh answers 503 (UL-940): pages and typed text stay, a message goes out once, when the
person presses Retry, and both tabs go on with the same session, also after they reload at once.

`tests/long-sidebar.spec.ts` covers a sidebar longer than the screen with unread channels in it, at 1024
and 1280 px: it scrolls inside itself and does not stretch the page (found with UL-851).

`tests/standup-participation.spec.ts` covers two people on one standup day (UL-374): the owner has
the day open, a colleague answers in a browser of their own, and the owner's counter and lists change
without a reload. The day is opened by `apps/api/prisma/open-standup-day.ts` through `runApiScript`,
because the worker opens it only at the scheduled time.

`tests/standup-settings-answer.spec.ts` covers the standup settings form (UL-738): the owner saves a
configuration that survives a reload, and a colleague's answer is read from the day in the history.

`tests/platform-admin.spec.ts` covers the platform admin's door (UL-741): an ordinary user gets the
not-found page at `/admin`; an admin sees only the code form until a fresh TOTP code opens Admin
Mode; a setting they change shows up in the audit journal. No seed user is a platform admin: the
role is granted only from the server's command line to a separate account with a confirmed email,
2FA and no workspace, so the test creates such an account and runs `apps/api/dist/cli.js
platform-admin grant` (`support/platform-admin.ts`). It changes
`access.email_verification_ttl_hours` and puts the default back.

`tests/demo-2-github.spec.ts` (UL-336) is the GitHub half of that story, on the single stand: the
owner makes a task from a message, a pull request that names it is opened and later merged, the
member's open board shows the card under Review and then Done, and the card leads back to the
message. It works in a workspace and project of its own. The stand has no GitHub:
`scripts/e2e.mjs` gives the api a made-up App, `apps/api/prisma/e2e-connect-repo.ts` connects the
repository (only in a database named `*_e2e`), and the test sends deliveries built from the api's
fixtures (`apps/api/test/fixtures/github-webhooks/scenario.ts`) and signed with the stand's
`GITHUB_APP_WEBHOOK_SECRET`. No step of the story calls GitHub: the webhook route and the
`pull_request` handler work from the delivery alone; only connecting a repository and pasting a
link ask GitHub, and the test does neither. With `E2E_REUSE_SERVERS=true`, start the api with the
same `GITHUB_APP_*` values.

`tests/auth.setup.ts` signs in as the seeded member once and saves `playwright/.auth/user.json`.
The `chromium` project reuses that state for normal tests. Ordinary authenticated tests import
`test` from `../support/test.js`: after each test the fixture writes the current cookie jar back to
the state file. That is necessary because refresh tokens rotate on every refresh; without it only
the first test could reuse the file. The explicit auth-flow test uses `@playwright/test` directly
and overrides the state with an empty one because its subject is the login form itself.

## Two users on two api instances (UL-197)

The technical spec asks to check users who are connected to different backend instances. Tests
named `*.multi.spec.ts` do that on a stand of their own, the realtime compose stack: two api
replicas and the built web app behind Traefik with the sticky cookie `io_srv`, the topology of
production (architecture §4.1). The ordinary `pnpm e2e` run never picks them up.

```bash
pnpm --filter @app/e2e exec playwright install chromium   # once per machine
pnpm e2e:multi                                            # build, start, migrate, seed, test
pnpm e2e:multi -- --headed                                # Playwright arguments pass through
pnpm e2e:multi down                                       # stop it, delete its volumes and images
```

`scripts/e2e-multi.mjs` runs `docker compose --profile realtime up --build --wait api worker web traefik`
under the compose project `app-e2e-multi`, so the stand has its own containers, volumes and
database and never touches your `app` stack or the `pnpm e2e` database. It publishes Traefik on
`127.0.0.1:58491` (Postgres `55291`, Redis `56291`, Mailpit `51291`/`58591`); override with
`E2E_MULTI_TRAEFIK_PORT` and the other `E2E_MULTI_*_PORT` variables, or the project name with
`E2E_MULTI_PROJECT`. Every variable compose interpolates is set by the script, so your `.env` does
not change the stand. The first run builds the api and web images (several minutes); the stand
stays up after a run, so the next one only rebuilds what changed and migrates and seeds again.
It runs `playwright.multi.config.ts`: no dev servers, `baseURL` is the stand's Traefik
(`E2E_MULTI_BASE_URL`), and the report goes to `playwright-report/multi/`.

`tests/two-instances.multi.spec.ts` holds two users in one test, each in an isolated
`BrowserContext` (own cookies, localStorage and sessionStorage; no shared `storageState` file):

1. `openOnDistinctInstances` in `support/instances.ts` opens the contexts and binds each to a
   replica before its first page loads. A context calls `GET /api/health` through its own cookie
   jar; Traefik answers from the next replica in round robin, sets `io_srv`, and the body names
   the replica (`instanceId`). If the replica is already taken by the other context, the helper
   drops that context's `io_srv` and asks again, up to 8 times.
2. The owner and the member from the seed sign in through the real form.
3. The test checks that the two `io_srv` values and the two `instanceId` values differ, and that
   after signing in each context still has the same cookie and both the page's own `fetch` and the
   context's request client reach the same replica.

`tests/demo-1.multi.spec.ts` is demo 1, the phase 5 exit scenario (UL-198), on the same stand:
the owner creates a workspace and its invitation link, the member joins through it, the owner
creates a project; then the owner creates a private channel, invites the member, both exchange
messages live across the two replicas, and after the owner removes the member, the member's open
page loses the channel (and a reload does not bring it back). Each part is a `test.step`, so a
failure names the step. Known gap: nothing can add a second person to a new project yet (no
project members UI or API), so the channel part runs in the seed project `DEV` of workspace `dev`.
Before calling it stable, run it ten times in a row:

```bash
pnpm e2e:multi -- --repeat-each=10 demo-1
```

`tests/demo-2.multi.spec.ts` (UL-335) goes on from a chat message to the board: the owner writes
about a bug in a new public channel of the seed project, creates a task from the message and
assigns the member, whose board, open on the other replica, shows the card without a reload. The
board does not listen to `task:created`; the card arrives with the `task:updated` of the
assignment.

`tests/board-live.multi.spec.ts` (UL-299): the owner drags a card on the project board, and it moves
on the board the member has open on the other replica.

`tests/thread-follow.multi.spec.ts` (UL-851): the owner replies in a thread the member has open on
the other replica. At the end of the thread the member sees each reply; scrolled up, their place
stays and "1 new reply" leads to it; a growing composer does not cover the last reply. In a
thread longer than a page the button leaves "Load more replies" free, at 1280 and 375 px.

`tests/unread-two-tabs.multi.spec.ts` (UL-252): the member has two signed-in contexts on different
replicas. The unread counter grows in both, reading in one clears the other, and closing one keeps
the member online for the owner; closing the last one shows "Offline" within the watched time. The
member is an account of the test's own: a seed user can stay online for up to about 55 s after an
earlier test closed their page (ping timeout plus grace), so never expect a seed user to be offline.

In CI the `e2e-multi` job runs `pnpm e2e:multi` under the same `e2e-changes` gate as `e2e` and
uploads `playwright-e2e-multi-artifacts` (report, traces) and prints the stand's container logs
when it fails. Like `e2e`, it is a required check.

Tests that build on it (UL-198 and later) call `openOnDistinctInstances(browser, 2, { baseURL,
locale })`, sign each page in, act in one browser and expect the result in the other: an event
that reaches a browser bound to the other replica has crossed instances through the Redis
adapter. Close the contexts after the test. Data created by one test stays in the stand's
database, so generate unique names as everywhere else.

## Rules for new tests

1. **Use accessible locators.** Prefer `getByRole` and `getByLabel`; reach for `getByTestId` only
   when a control has no accessible name. Do not depend on generated classes, CSS module names or
   DOM depth. This keeps tests stable when markup is refactored and also checks that controls
   expose accessible names.
   **Take names from the catalog, not from literals:** `t('auth.login.form.submit')` from
   `support/messages.ts` reads `apps/web/messages/en`, and the browser is pinned to `en-US` in
   `playwright.config.ts`. Russian tests (`*.ru.spec.ts`) use `translator('ru')` instead. A copy edit then never breaks a test, and no test hard-codes UI text.
2. **Never sleep on a timer.** Do not use `waitForTimeout`. Wait for a URL, a network response,
   or the visibility of a concrete element. Timer sleeps make tests both slow and flaky.
3. **Each test prepares its own data.** Use unique generated emails, names and slugs. Do not edit
   or delete the fixed seed users unless the seed contract itself is the subject of the test, and
   never clean shared tables from a test.
4. **Do not depend on test order.** A test must pass alone and together with the rest of the
   suite. Shared state belongs in the seed or in explicit setup, never in a previous test.
5. **Use the saved login state for ordinary authenticated tests.** The form login path is already
   covered by `auth-flow.spec.ts`; repeating it in every test makes the suite slow and couples
   unrelated tests to login. Import `test` from `../support/test.js` so the rotated refresh token
   is written back after the test. If a test checks session expiry or logout, use
   `@playwright/test` directly and explicitly override the saved state; do not let it overwrite
   the shared seed session with a signed-out one.
6. **Do not log passwords or tokens.** Dev seed passwords are obviously non-secret, but generated
   user passwords, refresh cookies and access tokens must not be printed.

## Debugging a failure

Locally the HTML report is in `e2e/playwright-report/`; open it after a run with:

```bash
pnpm --filter @app/e2e exec playwright show-report
```

On failure Playwright keeps screenshots, videos and traces in `e2e/test-results/`. A trace can be
opened with:

```bash
pnpm --filter @app/e2e exec playwright show-trace test-results/<test-dir>/trace.zip
```

In CI each `e2e-shard` job uploads its report and test results when it fails, as
`playwright-e2e-artifacts-1` or `-2`. Download that artifact first; do not debug only by retrying
the job.
`e2e-changes`, `e2e` and `e2e-multi` are required merge checks: a red browser test blocks the
merge. Playwright has no retries, so fix a flaky test instead of running the job again until it
passes.

To keep CI cheap the `e2e` job runs on a pull request only when the `e2e-changes` job finds a
change it covers (`scripts/e2e-changed.mjs`, tested in `pnpm test:root`): `apps/`, `packages/`,
`e2e/`, `scripts/e2e.mjs` and its helper `scripts/e2e-run.mjs`, the multi-instance stand
(`scripts/e2e-multi.mjs`, `compose.yaml`, `.dockerignore`), the browser install
(`scripts/e2e-playwright-install.sh`), the CI workflow and setup action, or what installs the workspace
(`package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `turbo.json`, `.nvmrc`). Markdown never
counts, and a file renamed out of a covered path counts by its old path. A docs-only pull request
shows `e2e` as skipped. Every push to `main` runs it. The Chromium download is cached per Playwright version; a cache hit still installs the system libraries it needs.
