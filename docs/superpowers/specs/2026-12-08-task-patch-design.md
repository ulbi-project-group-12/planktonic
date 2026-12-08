# Task PATCH with `version` and `TaskEvent` — design notes

**Ticket:** [UL-461](https://tracker.planktonic.app/tickets/UL-461)  
**Status:** proposed for review together with the implementation plan

## Intent

Add the server foundation shared by task editing, assignee/priority/due/status slices, history and GitHub automation: an atomic `PATCH` endpoint guarded by optimistic locking, with field-level audit events written in the same database transaction.

This is an educational slice for optimistic locking. The implementation should make the concurrency mechanism visible and reviewable, not hide it behind a generic database helper.

## Goals

- `PATCH /api/workspaces/:slug/projects/:key/tasks/:taskKey` accepts `version` plus at least one editable field. In this slice the fields are `title` and `description`.
- A matching version saves the real changes, increments `version` once per request and writes one `TaskEvent` row per changed field in the same transaction.
- A stale version answers `409` with a machine-readable error and the current task.
- A request whose normalized values equal the current values writes no event and does not increment `version`.
- Schemas for the request, success response and conflict response live in `packages/contracts`.
- The web MSW mocks can represent success, conflict and a 5xx failure.
- The field set is extensible: later tickets add a contract field and a registry entry rather than rewriting the transaction handler.

## Non-goals

- No editing UI, history endpoint or realtime invalidation in this ticket.
- No status, assignee, priority, due date, checklist or GitHub automation fields yet.
- No public `TaskEvent` response contract yet; UL-282 owns reading history.

## Constraints

- Prisma and SQL stay in `*.repository.ts` (`packages/config` `nest()` rule).
- `prisma/**` is under CODEOWNERS; the migration must match ADR-0003 and be easy to review.
- Error codes are added to `packages/contracts/src/errors.ts`, never inline.
- Error dictionaries in `apps/web/messages/{en,ru}/errors.json` are updated with the new code.
- Integration tests use real Postgres/Redis and the existing `useStand` harness.

## Decisions

### 1. `before` and `after` contain the complete field value

For `TITLE` and `DESCRIPTION`, `before` and `after` are JSON strings containing the complete normalized value. `description` is capped at 1000 characters, so storing the full text is cheap; it keeps every audit row self-contained and avoids inventing a diff format before the history UI exists. Later kinds can use kind-specific JSON shapes (for example, a status snapshot can include column id/name/category).

One PATCH request that changes two fields writes two rows, one per field, because `TaskEvent.kind` is field-specific. Shared request correlation is not needed in this slice; the rows share task, actor and transaction time.

### 2. The 409 body carries the canonical current task

Shape:

```json
{
  "statusCode": 409,
  "code": "task.version_conflict",
  "message": "The task has been changed by someone else",
  "error": "Conflict",
  "task": { "id": "…", "key": "WEB-12", "version": 3 }
}
```

`task` is the full existing `TaskResponse`, not a partial diff. The future editor can refresh its canonical copy from it while keeping the user's unsubmitted draft in local component state; entered data therefore is not sent back or merged by the server.

Because current `main` already contains UL-283, “full `TaskResponse`” means the task-detail representation, not the list representation: both the 200 response and the 409 `task` resolve `sourceMessage` with the same per-requesting-user logic as `Task_getByKey` (`null` when there is no linked source). Title/description PATCH never mutates the source link, but omitting that resolved block would make the mutation response unsafe as a replacement for the card's canonical server state.

### 3. The update is serialized by the task row and guarded by `WHERE version`

Inside one `prisma.$transaction` the repository:

1. re-reads workspace/project membership facts under row locks, as task creation already does;
2. locks the addressed task row with `SELECT … FOR UPDATE`;
3. checks the supplied version before deciding whether the payload is a no-op;
4. compares the normalized input with the locked row through a field registry;
5. runs the actual write as a conditional `updateMany({ where: { id, projectId, number, version } })` with `version: { increment: 1 }`;
6. inserts the event rows with `createMany` and re-reads the canonical row in the same transaction.

The row lock makes the comparison and event payload correct under concurrency; the conditional update remains the database-level guard. At `READ COMMITTED`, a waiter sees the winner's committed row after the lock is released and therefore conflicts instead of overwriting it.

A no-op does not increment `version`: the version represents a state change, and incrementing it would create conflicts for other editors even though nothing changed. A stale version still wins over no-op detection and returns 409.

### 4. A field registry is the extension point

`apps/api/src/modules/tasks/task-patch-fields.ts` contains the registry. Each entry names:

- the request key (`title`, `description`),
- the audit `kind` (`TITLE`, `DESCRIPTION`),
- how to read the current value from the locked task,
- how to translate the validated value into the Prisma update fragment.

The repository iterates the registry instead of hardcoding per-field branches. A later ticket adds its contract field plus a registry entry; if a field needs validation against other tables or value normalization, that ticket extends the entry shape, while the locking/version/event transaction remains unchanged.

### 5. `TaskEvent` follows ADR-0003 exactly

Prisma sketch:

```prisma
enum ActorType {
  USER
  GITHUB
  SYSTEM

  @@map("actor_type")
}

model TaskEvent {
  id         BigInt    @id @default(autoincrement())
  taskId     String    @map("task_id") @db.Uuid
  actorType  ActorType @map("actor_type")
  actorId    String?   @map("actor_id") @db.Uuid
  kind       String
  before     Json?
  after      Json?
  deliveryId String?   @map("delivery_id")
  createdAt  DateTime  @default(now()) @map("created_at") @db.Timestamptz(3)

  task  Task  @relation(fields: [taskId], references: [id], onDelete: Cascade)
  actor User? @relation(fields: [actorId], references: [id], onDelete: Restrict)

  @@index([taskId, id])
  @@map("task_events")
}
```

User edits write `actorType: 'USER'`, `actorId` and `deliveryId: null`. `GITHUB`/`SYSTEM` are already representable without a user id.

### 6. MSW uses stateful task handlers plus an explicit 5xx override

The hand-written MSW layer gains stateful task create/list/get/patch handlers backed by `api-mocks.tasks` in localStorage, following the message mock pattern. Success and 409 arise naturally from stored versions. A 5xx is not documented in OpenAPI (like other endpoints), so the public mock API exports `mockTaskUpdateServerError()` for tests that need it.

## Alternatives considered

- **Conditional update first, classify failures after** (the message-edit shape): fewer statements, but the event needs the locked pre-image. Reading values before the update would race; reading them after the update loses `before`. Retrying with a lock complicates the handler more than the chosen direct lock.
- **One event per request with an object of all changed fields:** fewer rows, but `kind` ceases to be field-specific and the history UI must know a second, request-level schema. Field rows match ADR-0003's examples (`STATUS`, `ASSIGNEE`, `DUE`, `DESCRIPTION`).
- **Truncated description or a diff:** smaller rows, but lossy and undefined for rendering. The 1000-character cap makes the complexity unnecessary.
- **Document 500 in OpenAPI solely to generate an MSW handler:** this would make the API contract noisier without improving the backend; the explicit exported mock helper is narrower.

## Left to the builder

- Exact SQL formatting generated by `prisma migrate dev`.
- Small TypeScript inference details inside the registry, as long as the public signatures in the plan hold.
- Whether `task.write_forbidden` copy is polished further; this plan already broadens it from "create" to "create or edit" because PATCH reuses the same permission and code.
