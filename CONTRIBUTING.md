# Contributing

How we work on this project. Setup and the release process are in the [README](README.md). The code
rules, for people and AI assistants alike, are in [AGENTS.md](AGENTS.md).

## Workflow

1. Take a ticket in the tracker.
2. Branch from `main`: `feat/UL-n-short-slug` or `fix/UL-n-short-slug` (`chore/` and `docs/` are
   also allowed), e.g. `feat/UL-12-health-endpoint`.
3. Make small commits.
4. Open a PR, get it reviewed, and add it to the merge queue (see "Merging").

This is trunk-based development: a branch lives at most 2 days, 5 at the hard limit, and waiting
for review counts toward that. Put unfinished work behind an env flag instead of keeping a long
branch.

## Commits and PR titles

The squash commit on `main` is the PR title, so write the title as a commit subject:
`type(scope): summary (UL-n)`, e.g. `feat(api): health endpoint (UL-12)`. Types: `feat`, `fix`,
`chore`, `docs`, `refactor`, `test`.

The `UL-n` key lets the tracker move the ticket (PR opened → IN_REVIEW, merged → DONE). For work
without a ticket, add `[no-ticket]` to the title. CI warns when the title has neither.

Commits inside your branch can be as small and informal as you like; they disappear in the squash.

## Pull requests

- Use the template ([.github/pull_request_template.md](.github/pull_request_template.md)). Fill in
  "Done when…" from the ticket's definition of done.
- Keep a PR at about 400 changed lines or fewer, excluding the lockfile and generated code. CI warns
  above 600. Ask for big PRs to be split.
- One ticket = one PR.
- CodeRabbit reviews every non-draft PR in Russian as the AI first pass. Answer or resolve each of
  its comments before asking a teammate to review. To ask it something, mention the bot in a PR
  comment. Its review never replaces the required human approval.
- CI must be green. The required checks are `lint`, `typecheck`, `test`, `build`, `name-guard`,
  `steiger`, `storybook`, `integration`, `e2e-changes`, `e2e` and `e2e-multi`. `integration` is
  skipped, which counts as passed, when the PR changes neither the api nor what it is built from
  (`scripts/integration-changed.mjs`). The browser jobs
  `e2e` and `e2e-multi` are skipped, which counts as passed, when the PR changes nothing they
  cover ([e2e/README.md](e2e/README.md)).

## Merging

`main` merges through GitHub's merge queue. Never merge `main` into your branch just to bring it up
to date: the queue does that for you.

- Once the PR is approved, click **Merge when ready** in the PR, or run
  `gh pr merge <n> --auto` (the queue sets the squash method). The PR joins the queue now if its checks are green, or as soon
  as they turn green.
- The queue squashes each PR onto the current `main` plus the PRs ahead of it, on a temporary
  `gh-readonly-queue/main/...` branch, and runs the required checks there (`ci.yml` on
  `merge_group`). Up to 5 PRs are built at once; each must be green on its own (`ALLGREEN`). The
  commit CI tested is the commit that lands on `main`.
- If a queued PR fails, the queue drops it and rebuilds the PRs behind it without it. Fix the
  branch and add it again. A real conflict with `main` (the same lines changed) still needs a merge
  or rebase of `main` into your branch; a PR that merely fell behind `main` does not.
- A push to a queued PR's branch takes it out of the queue.
- `e2e`, `e2e-multi` and `windows-check-api` do not run in the queue: they run on the PR and again
  on `main`. In the queue the skipped `e2e` and `e2e-multi` count as passed.

## Review

- First response within 24 h; approve or request changes within 48 h.
- Everyone reviews everyone, juniors included.
- Label comments with [Conventional Comments](https://conventionalcomments.org/): `praise:`,
  `nitpick:`, `suggestion:`, `issue:`, `question:`.
- Any teammate's approval merges any change, configs and the lockfile included. Review the checks
  as carefully as the code: a PR that loosens a lint rule, a test `include` or a `--max-warnings`
  flag can turn a required check green without testing anything.
- [.github/CODEOWNERS](.github/CODEOWNERS) only asks the lead to look at CI, repository rules and the
  shared lint presets; that review is not required.
- **Lead override.** The lead (org admin) may merge a PR without a teammate's approval through the
  ruleset bypass (`gh pr merge <n> --squash --admin`, or "Merge without waiting for requirements"
  in the UI), which also skips the merge queue: for example after pushing review fixes into someone's branch, when the lead's own
  approval no longer counts, or for the lead's own repository-rule PRs. The bypass works only
  through a pull request, never as a direct push, and is used only with every CI check green.

## Protecting `main`

GitHub protects `main` with the `main` ruleset: a pull request with green required checks and one
approval is the only way in, and a direct push is rejected for everyone. Two local guards stay as a
second line of defence:

- **The pre-push hook** (`.husky/pre-push`) refuses `git push` to `main` from your machine before
  GitHub does. Push your branch and open a PR instead.
- **The `main-push-guard` workflow** checks every push to `main`. A push that did not come from a
  merged PR, or a forced push, turns the job red and opens an issue for the lead.

## Local checks

The pre-commit hook (husky + lint-staged) formats and lints your staged files only. Before pushing,
run the checks of the required CI jobs:

```sh
pnpm check:all
```

It runs, in order: `pnpm format:check`, `pnpm check:pins`, `pnpm check:cyrillic`,
`pnpm check:migrations`, `pnpm lint:root`,
`pnpm turbo run lint typecheck test build`, `pnpm check:name`, `pnpm test:root`,
`pnpm --filter @app/web lint:fsd` and `pnpm --filter @app/web build-storybook`. It does not run
the integration suite or the browser tests, which need services.

## When GitHub Actions is down

If Actions is down for hours and a merge cannot wait, the lead may admin-merge a PR on the strength
of a local CI run. The rules:

1. Run the required checks on the exact PR head, merged onto the current `main`:

   ```sh
   scripts/local-ci.sh <PR> <full head sha>
   ```

   It merges the head into a throwaway worktree of `origin/main` and runs
   `pnpm install --frozen-lockfile`, `check:all`, `check:cyrillic`, `check:api`, name-guard with
   the image prefix CI uses, and the integration tests against throwaway Postgres and Redis
   containers (the images `ci.yml` pins). It does not run the browser tests.
   It needs Docker. `scripts/local-ci.sh main` checks `main` by itself.

2. Admin-merge only after it prints `ALL GREEN #<PR> <sha> on main <main sha>` for that exact
   head. `--match-head-commit` pins the head, but the squash lands on whatever `main` is at merge
   time, so first check that `main` has not moved since the run, and re-run the script if it has:

   ```sh
   git fetch origin main && git rev-parse origin/main   # must equal <main sha> from ALL GREEN
   gh pr merge <PR> --squash --admin --match-head-commit <full head sha>
   ```

3. When Actions is back, check that `ci` ran on the merge commit on `main`. If the staging deploy
   did not follow (the `workflow_run` event was lost), redeploy that commit by hand. The dispatch
   checks that the commit is on `main` and green before it deploys. Green is a successful `ci` run,
   or else passed required checks; skipped `e2e` and `e2e-multi` count only after a successful
   `e2e-changes`:

   ```sh
   gh workflow run staging.yml --ref main -f sha=<full merge commit sha>
   ```

   `main-push-guard` may still raise a false alarm if GitHub's own records lag; close the issue
   once the merge commit's PR is confirmed.

## Database migrations

Create every Prisma migration with:

```sh
pnpm db:new <name>        # e.g. pnpm db:new add_push_devices
```

It creates `apps/api/prisma/migrations/<UTC YYYYMMDDHHMMSS>_<name>/migration.sql` from the current
time, after every existing folder. Write the SQL there (or generate it with `prisma migrate diff`).
Never pick a timestamp by hand.

The `lint` check (`scripts/migrations.mjs`) fails when a migration your PR adds is not named that
way, does not sort strictly after the newest migration on `main`, shares its stamp or name with
another one, has a stamp from the future, or has no `migration.sql`. That happens when another PR
with a migration merged first: the error prints the `git mv` that gives the folder a fresh stamp.
Run it, commit and push; the SQL does not change. If you had applied the old name to your local
database, `pnpm --filter @app/api exec prisma migrate reset` rebuilds it. Locally,
`pnpm check:migrations` fetches `origin/main` and runs the same check against it.

Migrations already on `main` are frozen: the check also fails a PR that edits, deletes or renames
anything inside one of their folders (only `migration_lock.toml` may change). Put the change in a
new migration instead.

## Dependencies

Add versions only to the `catalog:` in `pnpm-workspace.yaml`, as exact versions (no `^` or `~`) at
least 14 days old, and refer to them with `catalog:` in the package. Commit the updated
`pnpm-lock.yaml`. The catalog and the lockfile are both owned by the lead, so any dependency change
needs the lead's review.

## Product name

Never write the product name in code, configs or docs. Import it from `@app/config/product`, or read
`PRODUCT_NAME` / `PRODUCT_SLUG` from the environment. In prose, say "this project". The `name-guard`
check fails otherwise.

## GSD

GSD is optional for everyone. The team process (tickets, `UL-n` branches, PRs, review) works the same
with or without it.

One hard rule, the one-driver rule: only the lead changes `.planning/` on `main`. Phase owners edit
only their own `.planning/phases/<N>-…` directory, on their phase branch.

- `/gsd-quick` for one ticket on your own branch.
- `/gsd-debug` for investigating a bug.
- `/gsd-pr-branch` before opening a PR, to drop `.planning/` commits so reviewers see only code.

## Language

Code, identifiers, commits and docs in English. Team chat in Russian.

## Interface text (i18n)

The web app is bilingual: English (default) and Russian, complete. New interface text goes only
through message keys, never as a literal in markup, and always in both languages in the same PR:
`apps/web/messages/en/<namespace>.json` and `apps/web/messages/ru/<namespace>.json`. Write the
English for English readers, not as a word-for-word translation. Logs, exceptions and server
messages stay English only; the API returns error codes and the web translates them. Namespaces,
the language rule and examples: [docs/i18n.md](docs/i18n.md).
