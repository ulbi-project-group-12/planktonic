# Guide for coding agents

The shared rules for every AI assistant (and person) that changes this repository. Keep code
uniform: find the closest existing module, follow it, and change as little as the task needs.

This file holds the rules and points to the documents that explain them. Do not copy those
documents here. If this file disagrees with the code or CI, trust the code and fix this file in
your PR.

## What this is

A work messenger for development teams: workspaces, projects, channels, direct messages, threads,
tasks created from messages, decisions, standups, GitHub integration and native apps. Two things
matter most: **no message is lost, duplicated or reordered**, and **access is checked on every
path** (HTTP, sockets, search, files, background jobs).

Stack in one glance. Exact package versions are in the `catalog:` of `pnpm-workspace.yaml`, and
the versions of services (Postgres, Redis, Traefik, SeaweedFS) are in the `compose*.yml` files;
check them before you rely on an API:

- **Monorepo:** pnpm and Turborepo, Node 26, TypeScript 6 (strict), Prettier 3 and ESLint 10.
- **Web:** Next.js 16 (App Router) with React 19, Tailwind CSS 4, shadcn-style kit in
  `shared/ui`, TanStack Query with Orval-generated hooks, Socket.IO client, Storybook 10.
- **Api:** NestJS 12 (ESM), zod 4 contracts, Prisma 7 on Postgres 18 (pgvector), Redis 8,
  Socket.IO 4 with the Redis Streams adapter, BullMQ 6 worker, S3 storage (SeaweedFS).
- **Native:** SwiftUI (iOS) and Jetpack Compose (Android), both on clients generated from the
  OpenAPI document, in the separate repository `ulbi-project-group-12/planktonic-mobile`.
- **Tests:** Vitest 5, Testing Library, Playwright (`e2e/`), MSW for api mocks.
- **Run and observe:** Docker Compose behind Traefik (edge and per-stack), two api replicas,
  Prometheus, Loki, Grafana, GlitchTip; LiveKit for voice rooms (`compose.livekit.yml`).

| Path                 | What lives there                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------- |
| `apps/web`           | Next.js App Router, Feature-Sliced Design ([README](apps/web/README.md))                    |
| `apps/api`           | NestJS (ESM), Prisma, Socket.IO, BullMQ worker ([README](apps/api/README.md))               |
| `packages/contracts` | zod schemas shared by web and api: REST, socket events, error codes                         |
| `packages/config`    | ESLint, TypeScript and Prettier presets, product name ([README](packages/config/README.md)) |
| `e2e`                | Playwright tests ([README](e2e/README.md))                                                  |

## Nested guides

Working in one of these folders? Read its own `AGENTS.md` too. It holds the rules and the
"where does this go" answers for that part, and points to the README for details.

- [apps/api/AGENTS.md](apps/api/AGENTS.md): layers, access checks, transactions, realtime, outbox, tests.
- [apps/web/src/AGENTS.md](apps/web/src/AGENTS.md) (covers all of `apps/web`): FSD layers, data, sockets, UI kit, text, tests.
- [packages/contracts/AGENTS.md](packages/contracts/AGENTS.md): schemas, error codes, generated clients.

## A feature, end to end

Most features touch the same places in the same order. Do them in this order and keep each step
inside the ticket:

1. Contract: schemas, error codes and socket events in `packages/contracts`, with tests.
2. Api: migration (`pnpm db:new`), repository, service, controller with its access declaration.
   Check access before and inside the transaction; publish to sockets after the commit.
3. `pnpm gen:api`; commit the output.
4. Web: generated hooks, a feature or entity slice, text in `messages/en` and `messages/ru`.
5. Tests: unit next to the code, an api integration test with the access-denied case, and an
   `e2e/` test for a user-visible flow that unit and integration tests cannot cover (required
   when two users or two tabs are involved). Keep e2e tests few: see the e2e README.
6. Run the checks below, read your own diff, then open the PR.

When unsure which way to go, find the closest module in "Examples to follow" and copy its shape.

## Read before you change

| You change                                | Read first                                                                                             |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Anything that crosses parts of the system | [Architecture overview](docs/architecture.md)                                                          |
| A route, a query or anything with access  | [ADR-0002](docs/adr/0002-permission-model.md), "Access checks" in the [api README](apps/api/README.md) |
| Messages or socket events                 | [ADR-0001](docs/adr/0001-realtime-protocol.md), [ADR-0006](docs/adr/0006-channel-event-delivery.md)    |
| Tables or migrations                      | [ADR-0003](docs/adr/0003-data-model.md), "Database migrations" in [CONTRIBUTING](CONTRIBUTING.md)      |
| An endpoint or its schema                 | [docs/api-openapi.md](docs/api-openapi.md)                                                             |
| Text a user sees                          | [docs/i18n.md](docs/i18n.md)                                                                           |
| A branch, a PR or a dependency            | [CONTRIBUTING](CONTRIBUTING.md)                                                                        |

An accepted [ADR](docs/adr/README.md) is a decision. Do not work around it in code: propose a new
ADR instead. "STACK §n" in code comments means `.planning/research/STACK.md`.

## Rules for all code

- **Contracts first.** Request, response and socket schemas live in `packages/contracts` (zod).
  Never redeclare an API type in web or api.
- **Generated code is never edited by hand.** After a contract change run `pnpm gen:api` (web
  client) and commit the result in the same PR. The native apps live in their own repository,
  [planktonic-mobile](https://github.com/ulbi-project-group-12/planktonic-mobile), which pulls the API document from `main` and
  regenerates the Swift and Kotlin clients there: no mobile step in a PR here.
- **English only** in code, comments, logs, errors and commits. Russian text lives in the
  dictionaries (`messages/ru`), tests and fixtures; `pnpm check:cyrillic` enforces it.
- **Never write the product name.** Import it from `@app/config/product`; in prose say "this
  project".
- **Dependencies:** prefer what is already installed. A new one goes to the `catalog:` in
  `pnpm-workspace.yaml` with an exact version at least 14 days old, and needs the lead's review.
  TypeScript stays on 6.x (typescript-eslint and NestJS do not accept 7 yet), and Prisma is pinned
  because its `latest` tag was a release candidate.
- **Do not weaken a check** to make it pass: no loosened lint rules, skipped tests or removed
  assertions. An `eslint-disable` needs a reason after `--`.
- **Secrets** never go into code, logs, tests or PRs. Do not read or commit `.env`; document new
  variables in `.env.example`.

## API (`apps/api`)

- **Layers, by file name:** `*.controller.ts` and gateways only adapt the transport and call a
  service; `*.service.ts` holds the rules; `*.repository.ts` is the only place for Prisma and raw
  SQL. ESLint enforces this.
- **Every route declares access:** exactly one of `@RequireAccess(...)` or `@Public()`.
- **Ask `AccessService` for permissions, not roles.** A resource the user may not see
  answers `404`; one they may see but not change answers `403`. A write checks access before the
  transaction and again inside it, under the row locks.
- **Errors:** `throw apiError(404, 'workspace.not_found')`, with the code from `ERROR_MESSAGES` in
  `packages/contracts/src/errors.ts`. The api returns codes; web turns them into text.
- **Validation:** pass the zod schema to `@Body`, `@Query` or `@Param`, and describe every response
  with `@ApiZodResponse`. No DTO classes.
- **Socket events** go out through `RealtimePublisher`, after the commit, never inside the
  transaction.
- **Migrations:** create them with `pnpm db:new <name>`. Never pick a timestamp by hand or edit a
  migration that is already on `main`.
- Relative imports end in `.js`.

## Web (`apps/web`)

- **Layers:** `_app` → `_pages` → `widgets` → `features` → `entities` → `shared`. Import only from
  layers to the right, and other slices only through their `index.ts`. Slices of one layer do not
  import each other, except an entity's `@x` public API. Steiger enforces this.
- `app/` holds routing only: each file re-exports or thinly wraps code from `src/`.
- **Data:** use the generated hooks from `@/shared/api`. Create a client only with
  `createQueryClient()`. Handle errors with its helpers (`hasApiStatus`, `getApiIssues`,
  `useApiErrorText`).
- **UI:** take components from `@/shared/ui` and style with Tailwind utilities and the design
  tokens. No CSS modules and no raw colours. Check both themes and the mobile width.
- **Text:** only through message keys, in `messages/en` and `messages/ru` in the same PR.
- A new kit component comes with stories and a test.

## Native apps

The iOS and Android apps live in
[planktonic-mobile](https://github.com/ulbi-project-group-12/planktonic-mobile). Its sync-api
workflow exports the OpenAPI document from `main` here, copies `packages/contracts/fixtures` and
`packages/config/product.ts`, regenerates both clients and opens a PR there. A change here never
needs a mobile step; a breaking API change still needs a plan for the apps already installed.

- Use the generated API client; do not hand-write requests or models that it already has.
- Keep strings in the platform's own resources, in English and Russian.
- A feature ships on the web first, unless the ticket says otherwise.

## Examples to follow

| Task                                               | Look at                                           |
| -------------------------------------------------- | ------------------------------------------------- |
| API module with a socket event                     | `apps/api/src/modules/reactions`                  |
| API write with the second access check under locks | `apps/api/src/modules/decisions`                  |
| Integration test against a real database           | `apps/api/test/integration/reactions.int-spec.ts` |
| Web feature: a dialog with a form                  | `apps/web/src/features/save-decision`             |
| Web page with a list                               | `apps/web/src/_pages/project/decisions`           |
| Contract with tests                                | `packages/contracts/src/reaction.ts`              |

## Tests

- Put a unit test next to the code: `*.spec.ts` in api, `*.test.ts(x)` in web and contracts.
- Anything that depends on SQL, locks or access rules also needs an integration test in
  `apps/api/test/integration`, including the case where access is denied.
- A bug fix comes with a test that fails without the fix.

## Before you open a PR

1. Run `pnpm check:all`. If you cannot, run `lint`, `typecheck` and `test` for the packages you
   changed, plus `pnpm --filter @app/web lint:fsd` for web, and let CI check the rest.
2. Read your own diff: nothing outside the ticket, no leftovers, no unrelated formatting.
3. Title: `type(scope): summary (UL-n)`, or `[no-ticket]` without a ticket. One ticket is one PR of about 400 changed lines or fewer.
4. Fill in the PR template and say plainly what you did not check.
5. If a rule here was wrong or missing, or an AI mistake could have been prevented by one line in
   an `AGENTS.md`, fix or add that line in the same PR.

Never push to `main`. Do not merge a PR or add it to the merge queue unless the person you work for
asks: it needs a teammate's approval and green CI (CONTRIBUTING, "Merging"). Do not change
`.planning/`, except a phase owner's own phase directory on the phase branch.
