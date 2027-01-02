# Guide for coding agents: `apps/api`

Read the root [AGENTS.md](../../AGENTS.md) first. This file adds what is specific to the NestJS
api and worker. It points to the [api README](README.md) for details; do not copy README text here.

## Two entry points, one codebase

- `src/main.ts` → `AppModule`: REST under `/api`, the Socket.IO gateway, Swagger. It only
  **enqueues** jobs.
- `src/worker.ts` → `WorkerModule`: a Nest application context with no HTTP and no sockets. Every
  BullMQ processor is a provider of `WorkerModule` only, never of `AppModule`.

Two api replicas run behind Traefik, so never keep state in process memory that a request on the
other replica needs. Shared state lives in Postgres or Redis.

## Where things live

| Path                                                                           | What it is                                                                                      |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `src/modules/<feature>/`                                                       | a feature: `*.controller.ts`, `*.service.ts`, `*.repository.ts`, `*.module.ts`, specs           |
| `src/core/access`                                                              | `AccessService`, `@RequireAccess`, the guards                                                   |
| `src/core/realtime`                                                            | `RealtimePublisher`, rooms, the Redis Streams adapter                                           |
| `src/core/outbox`                                                              | reliable side effects: outbox rows moved to queues by the worker                                |
| `src/core/queue`                                                               | BullMQ setup, queue names, the processor base class                                             |
| `src/core/storage`                                                             | the only S3 client (`StorageService`)                                                           |
| `src/core/audit`, `src/core/errors`, `src/core/logging`, `src/core/rate-limit` | audit log, `apiError`, redacting logs, per-user limits                                          |
| `prisma/`                                                                      | the models in `schema/*.prisma` and `migrations/`                                               |
| `test/`                                                                        | `**/*.e2e-spec.ts` (HTTP-level, no database) and `integration/**/*.int-spec.ts` (real services) |

The closest finished examples are named in the root guide ("Examples to follow"). Copy their
shape instead of inventing a new one.

## Adding or changing an endpoint

1. **Contract first.** Put the request and response zod schemas in `packages/contracts`. Never
   declare an API type in the api.
2. **Controller** only adapts HTTP: validate with the zod schema in `@Body`, `@Query` or `@Param`,
   call one service method, describe the answer with `@ApiZodResponse`. No Prisma, no rules.
   Declare access with exactly one of `@RequireAccess(...)` or `@Public()` (`@Public` lives in `src/modules/auth/decorators`).
   `core/access/route-access.spec.ts` fails the build for a route with neither or both.
3. **Service** holds the rules and calls repositories and other services.
4. **Repository** is the only file that touches Prisma or raw SQL.
5. **Errors:** `throw apiError(404, 'workspace.not_found')`. The code must exist in
   `ERROR_MESSAGES` in `packages/contracts/src/errors.ts`; add it there first. The api speaks
   English only and returns codes; web turns them into text.
6. Run `pnpm gen:api` and commit the generated files.
7. Write the negative access test and add the route to the table of
   [`docs/access-audit.md`](../../docs/access-audit.md): `core/access/access-audit.spec.ts` fails
   for a route that is not there.

## Access (the most important rule of the product)

Decided in [ADR-0002](../../docs/adr/0002-permission-model.md): deny by default, ask for
permissions and never for roles.

- A resource the user may not see answers `404`; one they may see but not change answers `403`.
- Anything of a connected GitHub repository (its name, pull requests, checks): ask
  `AccessService.canSeeRepo` ([ADR-0011](../../docs/adr/0011-repository-visibility.md)), never the
  project role alone.
- A route handler is not the only path. Sockets, search, files, the AI assistant, background
  jobs and exports each need their own check.
- A write checks access **twice**: `AccessService.can(...)` before the transaction, then the same
  rule on facts re-read **inside** the transaction under row locks, so a removal or an archive
  cannot slip in between. Follow `src/modules/decisions` and `src/modules/messages`.
- A new feature comes with a test where access is **denied** (see "Tests").

## Writing data and telling clients

- A write is one repository method that opens `this.prisma.$transaction` itself. Services never
  touch Prisma (ESLint enforces it). When a service must add an outbox or audit row in the same
  transaction, it passes the repository a callback that receives `tx`: see `completeImage` called
  from `files.service.ts`, or `tasks.repository.ts`, which writes its own outbox row.
- Idempotent client actions carry a client id (`clientMsgId`, `clientRequestId`); a retry returns
  the stored result and changes nothing. For a new one follow `createDecision` in
  `src/modules/decisions` and, in web, `createAttemptStore` in `@/shared/api`.
- **Publish to sockets after the commit, never inside the transaction.** Use
  `RealtimePublisher` (`publishToChannel`, `publishToUsers`, and `publishToTaskReaders` for task events), never the gateway. Delivery is at
  most once; the client heals gaps from `seq`, so an event must never be the only way to learn
  a fact. Do not let a publish failure fail the request.
- A **side effect that must happen** (a notification, a file preview, a Telegram message) goes
  through the outbox: `OutboxService.add(tx, type, payload)` inside that same transaction. Declare
  the event type and its payload schema in `core/outbox/outbox-events.ts`. Delivery is at least
  once, so a processor must be idempotent (deduplicate on the job id, which is the outbox id).
- Message numbers (`seq`) come from the channel row under its lock. Never compute one yourself.

## Background jobs

Add a processor to `WorkerModule`, not to `AppModule`. `src/worker.module.spec.ts` checks the
split. A job keeps BullMQ's single attempt unless its `add()` options (for an outbox event, the `options` of its `OUTBOX_EVENTS` entry) say otherwise, so decide
retries on purpose. Do not read request-scoped state in a job.

## Files

Only `StorageService` talks to S3. Downloads and uploads use presigned links of short life;
check access on every link request, because a link cannot be revoked.

## Database

- Create a migration with `pnpm db:new <name>` and **never** edit one already on `main` or
  pick a timestamp by hand. CI checks the migration order; locally run `pnpm check:migrations`.
- Prisma is pinned; do not bump it. The generated client is git-ignored.

## Logs, errors and privacy

- Never log message text, tokens, cookies or invite links. Logs redact known fields; do not rely
  on that for a new one.
- A 5xx goes to GlitchTip by itself. An `HttpException` (404, 403, 400) is an answer, not a fault.
- Relative imports end in `.js`.

## Tests

- Unit: `*.spec.ts` next to the code (Vitest, `unplugin-swc`). Import `describe`, `it`, `expect`
  from `vitest`.
- `test/**/*.e2e-spec.ts` are HTTP-level specs with no database; some boot the whole `AppModule`,
  others a partial test module; `pnpm test` never needs
  services.
- Anything that depends on SQL, locks, ordering or access rules needs an
  `test/integration/**/*.int-spec.ts` against real Postgres, Redis and S3. Include the case where
  access is denied and a repeated or concurrent request. The stand only accepts a database whose
  name ends in `_test` and a Redis database other than 0; the commands are in the README
  ("Integration tests").
- CI runs the integration suite in parts of about the same time, cut by
  `integration-times.json`. A new file needs no entry. When the parts drift apart, renew the
  table from a few green `ci` runs: `node scripts/integration-times.mjs <run id>...`.
- A bug fix comes with a test that fails without the fix. Do not weaken or skip a test to make
  CI green.

## Do not

- Put business rules in a controller or a gateway.
- Query Prisma outside `*.repository.ts`.
- Emit a socket event before the commit, or from inside a transaction.
- Add a route without an access declaration, or an error code at the throw site that is not in `ERROR_MESSAGES`.
- Hold per-process state that another replica would not see.
