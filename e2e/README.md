# Browser e2e tests

This package runs the real Next.js app and NestJS api in Chromium against Postgres and Redis.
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
- starts the api and web dev servers through Playwright's `webServer` management and stops them
  after the run.

If a default port is taken, set `E2E_WEB_PORT` / `E2E_API_PORT`; the run fails fast instead of
testing whatever already listens there. `E2E_REUSE_SERVERS=true` reuses api and web servers you
started yourself on those ports (faster iterations while writing a test).

Repeat runs must pass: the harness never drops or truncates the database, and tests generate
unique data. Override the `E2E_*` connection variables only for a deliberate custom stand, never
for a shared or production database: the run refuses a non-loopback Postgres or Redis host unless
`E2E_ALLOW_NONLOCAL=true`.

Playwright 1.65 supports current Linux distributions. On an old distribution that its Chromium
build no longer supports, run the tests on a supported development machine or in the CI job rather
than pinning a different Playwright version.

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

`tests/auth.setup.ts` signs in as the seeded member once and saves `playwright/.auth/user.json`.
The `chromium` project reuses that state for normal tests. Ordinary authenticated tests import
`test` from `../support/test.js`: after each test the fixture writes the current cookie jar back to
the state file. That is necessary because refresh tokens rotate on every refresh; without it only
the first test could reuse the file. The explicit auth-flow test uses `@playwright/test` directly
and overrides the state with an empty one because its subject is the login form itself.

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

In CI the `e2e` job uploads the report and test results as the `playwright-e2e-artifacts`
artifact when the job fails. Download that artifact first; do not debug only by retrying the job.
The CI job is intentionally not a required merge check yet. It becomes required only after the
lead has seen it run stably for about a week.

To keep CI cheap the `e2e` job runs on a pull request only when the `e2e-changes` job finds a
change it covers (`scripts/e2e-changed.mjs`, tested in `pnpm test:root`): `apps/`, `packages/`,
`e2e/`, `scripts/e2e.mjs`, the CI workflow and setup action, or what installs the workspace
(`package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `turbo.json`, `.nvmrc`). Markdown never
counts, and a file renamed out of a covered path counts by its old path. A docs-only pull request
shows `e2e` as skipped. Every push to `main` runs it. The Chromium download is cached per Playwright version; a cache hit still installs the system libraries it needs.
