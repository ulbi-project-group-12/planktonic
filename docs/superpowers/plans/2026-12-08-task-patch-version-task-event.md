# Task PATCH with Optimistic Locking and TaskEvent Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement an atomic task `PATCH` endpoint that uses optimistic locking, returns the current task on version conflicts, and writes field-level `TaskEvent` audit rows in the same transaction.

**Architecture:** The contracts package defines the patch body and the conflict envelope. `TasksRepository` owns one Prisma transaction that locks membership facts and the task row, compares a registry of editable fields, performs a conditional versioned update, inserts audit rows, and returns a typed outcome; `TasksService` maps that outcome to HTTP. OpenAPI regeneration gives the web typed hooks, while hand-written stateful MSW handlers model success/conflict and an exported override models a 5xx.

**Tech Stack:** NestJS 12 ESM, Prisma 7 + Postgres 18, zod v4 contracts, Vitest integration stand, Next.js/React Query/Orval/MSW.

**Spec:** `docs/superpowers/specs/2026-12-08-task-patch-design.md`; ticket [UL-461](https://tracker.planktonic.app/tickets/UL-461); ADR-0003 `docs/adr/0003-data-model.md`; architecture §5 `product/architecture#5-data-model-prisma-7-sketch`.

## Global Constraints

- Implement on branch `feat/UL-461-server-zadachi-patch-s-version-409-i` created from `origin/main` in an isolated worktree. Do not implement on `feat/UL-160-vkhod-cherez-github`.
- The research base is current `origin/main`, which already contains UL-283 (`sourceMessage`) and later migrations. Do not copy task files blindly from the checked-out UL-160 branch; apply this plan to the `origin/main` versions. Preserve the source-message behavior of task detail responses.
- Prisma and SQL only in `apps/api/src/**/*.repository.ts` and `apps/api/prisma/**` (`nest()` rule). `prisma/**` is CODEOWNERS-reviewed.
- Error codes come only from `packages/contracts/src/errors.ts`; update both web error dictionaries when adding or broadening one.
- Do not hand-edit `apps/web/src/shared/api/generated/**`; regenerate with `pnpm gen:api`.
- Commit style follows the repo: `feat(UL-461): …`, `fix(UL-461): …`, `chore(UL-461): …`.
- Integration tests need the compose services and these exact URLs: `DATABASE_URL=postgresql://app:app_dev_password@127.0.0.1:55432/app_ul461_test`, `REDIS_URL=redis://127.0.0.1:56379/2`.
- The final PR explanation must teach the optimistic-locking mechanism (educational mode) and disclose AI involvement per `project/ai`.

## Review Focus

- **Stale no-op:** a stale `version` must answer 409 even when the submitted values happen to equal the current row; otherwise a client silently accepts state it never read. Pinned in Task 3.
- **Clearing a description:** `description: ''` is present input, not an omitted field; when it differs it must save and write a `DESCRIPTION` event. Pinned in Task 3.
- **Mixed payload:** when `title` changes but `description` does not, exactly one event (`TITLE`) is written while both current values remain correct. Pinned in Task 3.
- **Parallel edits:** two PATCHes read at the same version must produce exactly one 200 and one 409, exactly one version increment, and only the winner's event rows. Pinned in Task 3.
- **Visibility versus writability:** a workspace member outside the project gets 404, while a workspace admin who can see the project but is not a project member gets 403. Pinned in Task 3.

---

### Task 1: Contracts and localized error copy

**Files:**

- Modify: `packages/contracts/src/task.ts`
- Modify: `packages/contracts/src/task.test.ts`
- Modify: `packages/contracts/src/errors.ts`
- Modify: `packages/contracts/src/index.ts`
- Modify: `apps/web/messages/en/errors.json`
- Modify: `apps/web/messages/ru/errors.json`

**Interfaces:**

- Consumes: existing `TaskTitleSchema`, `TaskDescriptionSchema`, `TaskResponseSchema`, `HttpErrorResponse`, `validation.empty_update`.
- Produces:
  - `UPDATE_TASK_FIELDS: readonly ['title', 'description']`
  - `UpdateTaskRequestSchema` / `UpdateTaskRequest` with `{ version: number; title?: string; description?: string }`
  - `TaskVersionConflictResponseSchema` / `TaskVersionConflictResponse`, the error envelope plus `task: TaskResponse`
  - error code `'task.version_conflict'`

- [ ] **Step 1: Write the failing contract tests**

In `packages/contracts/src/task.test.ts`, add tests equivalent to:

```ts
it('accepts a patch with version and normalizes editable fields', () => {
  expect(
    UpdateTaskRequestSchema.parse({
      version: 2,
      title: '  Rename task  ',
      description: '  New details  ',
    }),
  ).toEqual({ version: 2, title: 'Rename task', description: 'New details' });
  expect(UpdateTaskRequestSchema.parse({ version: 2, description: '' })).toEqual({
    version: 2,
    description: '',
  });
});

it('requires at least one editable field besides version', () => {
  const result = UpdateTaskRequestSchema.safeParse({ version: 2 }, { reportInput: true });
  expect(result.success).toBe(false);
  if (!result.success) {
    expect(result.error.issues.map((issue) => toValidationIssue(issue))).toEqual([
      expect.objectContaining({ code: 'validation.empty_update' }),
    ]);
  }
});

it('rejects an unknown field or an out-of-range version', () => {
  expect(UpdateTaskRequestSchema.safeParse({ version: 1, title: 'x', assignee: 'u' }).success).toBe(
    false,
  );
  for (const version of [undefined, 0, 1.5, 2_147_483_648]) {
    expect(UpdateTaskRequestSchema.safeParse({ version, title: 'x' }).success).toBe(false);
  }
});

it('describes a 409 carrying the current task', () => {
  const conflict = {
    statusCode: 409,
    code: 'task.version_conflict',
    message: 'The task has been changed by someone else',
    error: 'Conflict',
    task,
  };
  expect(TaskVersionConflictResponseSchema.parse(conflict)).toEqual(conflict);
  expect(
    TaskVersionConflictResponseSchema.safeParse({ ...conflict, task: undefined }).success,
  ).toBe(false);
});
```

Import `toValidationIssue` from `./validation-issue.js` for the refine assertion.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm --filter @app/contracts exec vitest run src/task.test.ts`  
Expected: FAIL because `UpdateTaskRequestSchema` and `TaskVersionConflictResponseSchema` are not exported yet.

- [ ] **Step 3: Implement the contracts**

In `packages/contracts/src/task.ts`:

```ts
export const UPDATE_TASK_FIELDS = ['title', 'description'] as const;

export const UpdateTaskRequestSchema = z
  .strictObject({
    version: z.number().int().min(1).max(2_147_483_647),
    title: TaskTitleSchema.optional(),
    description: TaskDescriptionSchema.optional(),
  })
  .refine((body) => UPDATE_TASK_FIELDS.some((field) => body[field] !== undefined), {
    error: 'At least one field must be provided',
    params: { code: 'validation.empty_update' },
  });

export type UpdateTaskRequest = z.infer<typeof UpdateTaskRequestSchema>;

export const TaskVersionConflictResponseSchema = HttpErrorResponse.extend({
  statusCode: z.literal(409),
  code: z.literal('task.version_conflict'),
  task: TaskResponseSchema,
});

export type TaskVersionConflictResponse = z.infer<typeof TaskVersionConflictResponseSchema>;
```

Import `HttpErrorResponse` from `./errors.js`. In `errors.ts` add:

```ts
'task.version_conflict': 'The task has been changed by someone else',
```

Broaden the existing fallback to `'task.write_forbidden': 'Task write forbidden'` because PATCH reuses the same permission/code. Export the new schemas/types/constants from `index.ts`.

- [ ] **Step 4: Update the web error dictionaries**

In `apps/web/messages/en/errors.json` under `api.task`:

```json
"write_forbidden": "You cannot create or edit tasks in this project.",
"version_conflict": "The task was changed elsewhere. Review it and try again."
```

In `apps/web/messages/ru/errors.json`:

```json
"write_forbidden": "Вы не можете создавать и редактировать задачи этого проекта.",
"version_conflict": "Задача изменена в другом месте. Проверьте её и попробуйте ещё раз."
```

- [ ] **Step 5: Run the contract and dictionary tests, then rebuild contracts**

Run:

```sh
pnpm --filter @app/contracts exec vitest run src/task.test.ts src/errors.test.ts
pnpm --filter @app/web exec vitest run src/shared/i18n/messages/messages.test.ts
pnpm --filter @app/contracts build
```

Expected: all PASS; the build is required because the api package consumes `@app/contracts` through its built entrypoint.

- [ ] **Step 6: Commit**

```sh
git add packages/contracts/src/task.ts packages/contracts/src/task.test.ts \
  packages/contracts/src/errors.ts packages/contracts/src/index.ts \
  apps/web/messages/en/errors.json apps/web/messages/ru/errors.json
git commit -m "feat(UL-461): task patch contracts"
```

---

### Task 2: `TaskEvent` Prisma model and migration

**Files:**

- Modify: `apps/api/prisma/schema/task.prisma`
- Modify: `apps/api/prisma/schema/user.prisma`
- Create: `apps/api/prisma/migrations/<timestamp>_task_events/migration.sql`

**Interfaces:**

- Consumes: existing `Task` and `User` models.
- Produces: Prisma models/enums `TaskEvent`, `ActorType`; generated client property `prisma.taskEvent`.

- [ ] **Step 1: Add the Prisma model**

In `apps/api/prisma/schema/task.prisma` add the exact model/enum from the design doc section 5. Add `events TaskEvent[]` to `Task`. In `apps/api/prisma/schema/user.prisma` add `taskEvents TaskEvent[]` to `User`.

- [ ] **Step 2: Generate the client and typecheck the schema change**

Run:

```sh
pnpm --filter @app/api generate
pnpm --filter @app/api typecheck
```

Expected: PASS; `src/generated/prisma` remains git-ignored.

- [ ] **Step 3: Create the migration**

Start services if needed (`pnpm services:up`), then run:

```sh
DATABASE_URL=postgresql://app:app_dev_password@127.0.0.1:55432/app_ul461_dev \
pnpm --filter @app/api exec prisma migrate dev --name task_events
```

Expected: one new migration directory. If Prisma reports drift or asks to reset, stop and investigate; do not accept a destructive reset.

- [ ] **Step 4: Inspect and verify the migration**

Open the generated `migration.sql` and verify it contains exactly the intended objects:

- enum type `actor_type` with `USER`, `GITHUB`, `SYSTEM`;
- table `task_events` with `id BIGSERIAL`, uuid `task_id`/`actor_id`, nullable JSON `before`/`after`, nullable `delivery_id`, `created_at TIMESTAMPTZ(3) DEFAULT now()`;
- index on `(task_id, id)`;
- FK `task_id → tasks(id) ON DELETE CASCADE` and `actor_id → users(id) ON DELETE RESTRICT`.

Then apply it to the test database:

```sh
DATABASE_URL=postgresql://app:app_dev_password@127.0.0.1:55432/app_ul461_test pnpm db:migrate
```

Expected: migration applied without error.

- [ ] **Step 5: Commit**

```sh
git add apps/api/prisma/schema/task.prisma apps/api/prisma/schema/user.prisma \
  apps/api/prisma/migrations/*task_events
git commit -m "feat(UL-461): task events table"
```

---

### Task 3: Atomic PATCH transaction, service, controller, and integration tests

**Files:**

- Create: `apps/api/src/modules/tasks/task-patch-fields.ts`
- Modify: `apps/api/src/modules/tasks/tasks.repository.ts`
- Modify: `apps/api/src/modules/tasks/tasks.service.ts`
- Modify: `apps/api/src/modules/tasks/tasks.controller.ts`
- Modify: `apps/api/test/integration/tasks.int-spec.ts`
- Modify: `apps/api/src/openapi.spec.ts`

**Interfaces:**

- Consumes: `UpdateTaskRequest`, `TaskVersionConflictResponseSchema`, `TaskEvent` client model, `AccessService.canReadTaskFacts/canWriteTaskFacts`.
- Produces:
  - `TASK_PATCH_FIELDS` registry entries `{ key, eventKind, current(task), write(value) }`
  - `TasksRepository.updateTask(workspaceId, projectId, number, input, userId, access): Promise<UpdateTaskRepositoryResult>`
  - `UpdateTaskRepositoryResult = { status: 'updated' | 'unchanged' | 'conflict'; task: TaskRow } | { status: 'project_not_found' | 'task_not_found' | 'forbidden' }`
  - `TasksService.updateTask(slug, key, taskKey, input, userId): Promise<TaskResponse>`
  - `PATCH /api/workspaces/:slug/projects/:key/tasks/:taskKey`, operationId `Task_update`

- [ ] **Step 1: Write the first failing integration tests**

In `apps/api/test/integration/tasks.int-spec.ts`, add a local helper:

```ts
async function patchTask(
  slug: string,
  taskKey: string,
  body: unknown,
  userId = DEFAULT_AUTHOR_ID,
): Promise<Response> {
  const app = stand.apps[0]!;
  return fetch(`${await app.getUrl()}/api/workspaces/${slug}/projects/WEB/tasks/${taskKey}`, {
    method: 'PATCH',
    headers: {
      authorization: await authorization(app, userId),
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}
```

Add a `describe('PATCH …/tasks/:taskKey (UL-461)')` with these tests/assertions:

```ts
it('updates title and description, increments version and writes one event per field', async () => {
  const { workspace } = await fixture();
  await createTask(workspace.slug, 'Old title');
  const response = await patchTask(workspace.slug, 'WEB-1', {
    version: 1,
    title: '  New title  ',
    description: '  New details  ',
  });

  expect(response.status).toBe(200);
  expect(TaskResponseSchema.parse(await response.json())).toMatchObject({
    title: 'New title',
    description: 'New details',
    version: 2,
  });
  const events = await stand.prisma.taskEvent.findMany({ orderBy: { id: 'asc' } });
  expect(events).toHaveLength(2);
  expect(events).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: 'TITLE',
        before: 'Old title',
        after: 'New title',
        actorType: 'USER',
        actorId: DEFAULT_AUTHOR_ID,
        deliveryId: null,
      }),
      expect.objectContaining({
        kind: 'DESCRIPTION',
        before: 'Details of Old title',
        after: 'New details',
        actorType: 'USER',
        actorId: DEFAULT_AUTHOR_ID,
        deliveryId: null,
      }),
    ]),
  );
});

it('returns the unchanged task without an event or version increment for a no-op', async () => {
  // createTask('Same title') stores description 'Details of Same title'.
  // PATCH { version: 1, title: 'Same title', description: 'Details of Same title' }.
  // Assert 200, version 1, and taskEvent.count() === 0.
});

it('answers 409 with the current task for a stale version', async () => {
  // First patch title at version 1, then PATCH again with version 1.
  // Parse the second body with TaskVersionConflictResponseSchema and assert
  // task.version === 2, task carries the first patch's values, and only the first event exists.
});
```

- [ ] **Step 2: Run the integration spec to verify the tests fail**

Run:

```sh
DATABASE_URL=postgresql://app:app_dev_password@127.0.0.1:55432/app_ul461_test \
REDIS_URL=redis://127.0.0.1:56379/2 \
pnpm --filter @app/api exec vitest run --config vitest.integration.config.ts test/integration/tasks.int-spec.ts
```

Expected: FAIL, with PATCH answered 404/405 because the route does not exist.

- [ ] **Step 3: Implement the field registry**

Create `apps/api/src/modules/tasks/task-patch-fields.ts`:

```ts
export type TaskPatchData = { title?: string; description?: string };

export interface TaskPatchField {
  key: 'title' | 'description';
  eventKind: 'TITLE' | 'DESCRIPTION';
  current(task: { title: string; description: string }): string;
  write(value: string): TaskPatchData;
}

export const TASK_PATCH_FIELDS: readonly TaskPatchField[] = [
  {
    key: 'title',
    eventKind: 'TITLE',
    current: (task) => task.title,
    write: (title) => ({ title }),
  },
  {
    key: 'description',
    eventKind: 'DESCRIPTION',
    current: (task) => task.description,
    write: (description) => ({ description }),
  },
];
```

- [ ] **Step 4: Implement `TasksRepository.updateTask`**

Use the exact transaction sequence from design decision 3. Keep all Prisma/SQL in this repository file:

1. Extract the duplicated membership-fact reads of `createTask` into a private helper returning `{ workspaceRole, projectRole } | null`; preserve the existing `FOR SHARE` / `FOR UPDATE OF pm FOR SHARE OF u` locking behavior and keep `createTask` behavior unchanged.
2. In `updateTask`, read those facts in the transaction. Map no workspace membership or failed `access.canRead` to `{ status: 'project_not_found' }`; failed `access.canWrite` to `{ status: 'forbidden' }`.
3. Lock the task row:

```sql
SELECT id FROM tasks
WHERE project_id = ${projectId}::uuid AND number = ${number}
FOR UPDATE
```

If absent, return `{ status: 'task_not_found' }`; otherwise read the full `TaskRow` with `tx.task.findUniqueOrThrow` and `taskInclude` in the same transaction. 4. If `task.version !== input.version`, return `{ status: 'conflict', task }` before no-op detection. 5. Iterate `TASK_PATCH_FIELDS` (the registry itself is Prisma-free, preserving the `nest()` boundary); for each input value that is not `undefined` and not `Object.is` equal to the current value, collect `{ field, before, after }`. If none, return `{ status: 'unchanged', task }`. 6. Merge the entries' `field.write(after)` fragments and run `tx.task.updateMany` with `where: { id: task.id, projectId, number, version: input.version }` and data plus `version: { increment: 1 }`. If `count !== 1`, re-read and classify as conflict or missing defensively. 7. `tx.taskEvent.createMany` one row per change with `taskId`, `actorType: 'USER'`, `actorId: userId`, `kind`, `before`, `after`, `deliveryId: null`. 8. Re-read the updated row in the same transaction and return `{ status: 'updated', task }`.

- [ ] **Step 5: Implement the service mapping and route**

In `TasksService`:

- extract the existing project-key/number parsing from `getTask` into a private helper so GET and PATCH share the composite-key rule;
- add `updateTask(...)` with the interface above;
- perform `requireReadableProject`, then the preliminary `project.task.write` check (403 `task.write_forbidden`);
- pass object callbacks into the repository: `canRead` delegates to `access.canReadTaskFacts`, `canWrite` to `access.canWriteTaskFacts`;
- map `project_not_found` to 404 `project.not_found`, `task_not_found` to 404 `task.not_found`, `forbidden` to 403 `task.write_forbidden`;
- extract the GET detail response construction into a private helper, for example `toDetailedResponse(task, user)`, which resolves `sourceMessage` through the existing UL-283 logic (`null` when there is no linked message) and returns the complete detail representation;
- map both `updated` and `unchanged` to `TaskResponseSchema.parse(await this.toDetailedResponse(result.task, user))`; PATCHing title/description never changes `sourceMessageId`, but the mutation response is consumed as a task-card representation and must not silently drop the source block;
- for `conflict`, throw `new ConflictException(TaskVersionConflictResponseSchema.parse({ ...errorBody(409, 'task.version_conflict'), task: await this.toDetailedResponse(result.task, user) }))` (`errorBody` is already exported from `core/errors/api-error.ts`); the conflict task is the same complete detail representation.

In `TasksController` add `@Patch('projects/:key/tasks/:taskKey')` with `TaskKeyParamsSchema`, `UpdateTaskRequestSchema`, `RequireAccess({ kind: 'authenticated' })`, operationId `Task_update`, and zod responses 200/400/401/403/404/409 (409 uses `TaskVersionConflictResponseSchema`). In `apps/api/src/openapi.spec.ts`, insert exactly `'patch /api/workspaces/{slug}/projects/{key}/tasks/{taskKey} Task_update',` after the existing `patch …/projects/{key} Project_update` entry so the api unit suite stays green.

- [ ] **Step 6: Run the first integration tests and make them pass**

Run the same filtered integration command from Step 2. Expected: the three new tests PASS; existing task tests still PASS.

- [ ] **Step 7: Add the remaining concurrency, edge and access tests**

Add these tests to the same describe block:

```ts
it('answers 409 for a stale version even when the values are unchanged', async () => {
  // Create, patch title to reach version 2, then send the current values with version 1.
  // Assert 409 and no additional TaskEvent.
});

it('clears a description with an empty string and records the full values', async () => {
  // createTask already stores a non-empty description, so PATCH version 1 { description: '' }.
  // Assert 200, version 2, and a DESCRIPTION event whose after is exactly ''.
});

it('writes an event only for fields that really changed in a mixed payload', async () => {
  // PATCH version 1 { title: 'Changed', description: 'Details of Original' } where that description is already stored.
  // Assert one event, kind TITLE.
});

it('keeps the resolved source message in success and conflict task payloads', async () => {
  // Move the existing UL-283 addChannelMessage helper (or an equivalent minimal setup) to outer
  // scope without changing its behavior. Create a readable channel message, create the task with
  // sourceMessageId, then PATCH its title at version 1. Assert the 200 task.sourceMessage has the
  // same messageId/channelId/authorName/preview shape as Task_getByKey. Repeat with stale version 1
  // and assert the 409 task carries the same resolved sourceMessage.
});

it('lets exactly one of two parallel edits at the same version win', async () => {
  const [first, second] = await Promise.all([
    patchTask(slug, 'WEB-1', { version: 1, title: 'First winner candidate' }),
    patchTask(slug, 'WEB-1', { version: 1, title: 'Second winner candidate' }),
  ]);
  expect([first.status, second.status].sort()).toEqual([200, 409]);
  const stored = await stand.prisma.task.findFirstOrThrow();
  expect(stored.version).toBe(2);
  expect(await stand.prisma.taskEvent.count()).toBe(1);
});

it('validates the patch body', async () => {
  // { version: 1 } answers 400 with an issue coded validation.empty_update;
  // { version: 1, title: 'x', unknown: true } answers 400.
});

it('hides a member outside the project and forbids a visible workspace admin', async () => {
  // Reuse the user setup of the existing task access test.
  // Workspace MEMBER outside project: PATCH -> 404.
  // Workspace ADMIN outside project: PATCH -> 403.
});

it('answers 404 for a task key of another project key or a missing number', async () => {
  // PATCH WEB-2 and PL-1 under project WEB -> 404 task.not_found.
});
```

The comments are instructions, not literals: write the concrete assertions using the same helpers and user-creation style already present in `tasks.int-spec.ts`.

- [ ] **Step 8: Run the whole task integration spec**

Run the same filtered integration command. Expected: all tests in `test/integration/tasks.int-spec.ts` PASS.

- [ ] **Step 9: Run api unit tests and lint/typecheck for the touched slice**

Run:

```sh
pnpm --filter @app/api test
pnpm --filter @app/api typecheck
pnpm --filter @app/api lint
```

Expected: PASS.

- [ ] **Step 10: Commit**

```sh
git add apps/api/src/modules/tasks apps/api/test/integration/tasks.int-spec.ts apps/api/src/openapi.spec.ts
git commit -m "feat(UL-461): atomic task patch with events"
```

---

### Task 4: OpenAPI expectations and generated web client

**Files:**

- Modify: `apps/api/src/openapi.spec.ts`
- Modify generated output only through Orval: `apps/web/src/shared/api/generated/**`

**Interfaces:**

- Consumes: `Task_update` controller operation from Task 3.
- Produces: generated `taskUpdate`/`useTaskUpdate` client functions and `TaskUpdate*`/conflict model types.

- [ ] **Step 1: Add the contract assertions**

In `apps/api/src/openapi.spec.ts`, add a block for the task PATCH operation checking:

- request schema requires `version` and has optional `title`/`description`;
- `version` has `type: 'integer'`, `minimum: 1`, `maximum: 2147483647`;
- responses include 200, 400, 401, 403, 404, 409;
- the 409 schema requires `task` in addition to `statusCode`, `code`, `message`, `error`.

Do not overassert zod-to-OpenAPI representation details (`const`, `enum`, `allOf`) beyond those stable requirements.

- [ ] **Step 2: Run the OpenAPI unit test**

Run: `pnpm --filter @app/api exec vitest run src/openapi.spec.ts`  
Expected: PASS.

- [ ] **Step 3: Regenerate the web client**

Run: `pnpm gen:api`  
Expected: generated files include `taskUpdate*` models and `useTaskUpdate`; no generator errors.

- [ ] **Step 4: Verify generated output is reproducible**

Run: `pnpm check:api`  
Expected: PASS with no generated-diff complaint.

- [ ] **Step 5: Commit**

```sh
git add apps/api/src/openapi.spec.ts apps/web/src/shared/api/generated
git commit -m "chore(UL-461): regenerate the web api client"
```

---

### Task 5: Stateful MSW task mocks and the 5xx override

**Files:**

- Modify: `apps/web/src/shared/api-mocks/handlers.ts`
- Modify: `apps/web/src/shared/api-mocks/index.ts`
- Modify: `apps/web/src/shared/api-mocks/handlers.test.ts`

**Interfaces:**

- Consumes: `CreateTaskRequestSchema`, `UpdateTaskRequestSchema`, `TaskKeyParamsSchema`, `TaskResponseSchema`, `TaskVersionConflictResponseSchema`.
- Produces:
  - internal `createTaskHandlers(workspaces, projects)` with stateful POST/list/get/PATCH behavior;
  - exported `mockTaskUpdateServerError()` MSW handler answering the api exception filter's exact generic 500 envelope (`statusCode`/`code`/`message`, without `error`);
  - localStorage key `api-mocks.tasks` following the message-mock persistence pattern.

- [ ] **Step 1: Write the failing mock tests**

Add tests to `apps/web/src/shared/api-mocks/handlers.test.ts` equivalent to:

```ts
it('stores tasks and patches them with optimistic versions', async () => {
  await postWorkspace({ name: 'Task Team', slug: 'task-team' });
  await postProject('task-team', { name: 'Web', key: 'WEB' });
  const created = await fetch(
    'http://api.example.invalid/api/workspaces/task-team/projects/WEB/tasks',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Original', description: 'Details' }),
    },
  );
  expect(created.status).toBe(201);
  const task = TaskResponseSchema.parse(await created.json());
  expect(task).toMatchObject({ key: 'WEB-1', version: 1, status: 'TODO' });

  const patch = (version: number, body: object) =>
    fetch(`http://api.example.invalid/api/workspaces/task-team/projects/WEB/tasks/${task.key}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version, ...body }),
    });

  const updated = await patch(1, { title: 'Updated' });
  expect(updated.status).toBe(200);
  expect(TaskResponseSchema.parse(await updated.json())).toMatchObject({
    title: 'Updated',
    description: 'Details',
    version: 2,
  });

  const stale = await patch(1, { title: 'Too late' });
  expect(stale.status).toBe(409);
  expect(TaskVersionConflictResponseSchema.parse(await stale.json()).task).toMatchObject({
    title: 'Updated',
    version: 2,
  });

  const noop = await patch(2, { title: 'Updated' });
  expect(noop.status).toBe(200);
  expect(TaskResponseSchema.parse(await noop.json()).version).toBe(2);

  const cleared = await patch(2, { description: '' });
  expect(TaskResponseSchema.parse(await cleared.json())).toMatchObject({
    description: '',
    version: 3,
  });
});

it('provides a 5xx override for task update failure paths', async () => {
  server.use(mockTaskUpdateServerError());
  const response = await fetch(
    'http://api.example.invalid/api/workspaces/missing-team/projects/WEB/tasks/WEB-1',
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 1, title: 'x' }),
    },
  );
  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({ code: 'server.internal' });
});
```

Use a fresh workspace slug if `task-team` already exists in the persisted mock storage; the assertions must not depend on resetting other tests' localStorage.

- [ ] **Step 2: Run the mock tests to verify they fail**

Run: `pnpm --filter @app/web exec vitest run src/shared/api-mocks/handlers.test.ts`  
Expected: FAIL because POST/PATCH tasks are unhandled or answered incorrectly and `mockTaskUpdateServerError` is not exported.

- [ ] **Step 3: Implement stateful task handlers**

In `handlers.ts`:

- import the task schemas/types and `uuidv7` is already available;
- add `const TASKS_KEY = 'api-mocks.tasks';`;
- define `MockTask = TaskResponse & { workspaceSlug: string; projectKey: string }`;
- store `Map<string, MockTask[]>` keyed by `${slug}#${projectKey}` and load/save it with `loadMap`/`saveMap`;
- implement internal `createTaskHandlers(workspaces, projects)` and spread it into `createApiHandlers()` after `createProjectHandlers`.

Behavior requirements:

- POST validates params/body, requires existing workspace/project, allocates the next project-local number (`max + 1`, starting at 1), returns `201` with `status: 'TODO'`, `version: 1`, `createdAt`, and the mock user as author. Like the real create response for a task without a resolved source, the POST response omits `sourceMessage`.
- GET list returns the project's tasks ordered by number, with internal `workspaceSlug`/`projectKey` stripped and `sourceMessage` omitted, matching the server's list representation.
- GET one validates `TaskKeyParamsSchema`, requires the key's project part to match the route, and returns 404 `task.not_found` for a missing number or foreign project prefix. For a task without a linked source, detail GET and PATCH responses include `sourceMessage: null`, matching the server's detail representation. Resolving a real UL-283 source block is outside this mock slice; tests that need one override the handler, as existing task-card tests already do.
- PATCH validates params/body, returns 404 for missing task, compares stored `version`, answers the exact 409 contract with the current task on mismatch, otherwise applies only provided fields. If at least one value really changed, increment `version` by 1; if none changed, return the stored task unchanged. Persist after mutation.
- Permission modelling is intentionally not expanded: like the existing project mocks, every caller is treated as able to write once the workspace/project exists. Tests needing 403 override the handler.

- [ ] **Step 4: Export the 5xx override**

Implement and export from `handlers.ts` plus the public `apps/web/src/shared/api-mocks/index.ts`:

```ts
export function mockTaskUpdateServerError() {
  return http.patch('*/api/workspaces/:slug/projects/:key/tasks/:taskKey', () =>
    HttpResponse.json(
      {
        statusCode: 500,
        code: 'server.internal',
        message: 'Internal server error',
      },
      { status: 500 },
    ),
  );
}
```

- [ ] **Step 5: Run the mock and web tests**

Run:

```sh
pnpm --filter @app/web exec vitest run src/shared/api-mocks/handlers.test.ts
pnpm --filter @app/web test
```

Expected: PASS.

- [ ] **Step 6: Commit**

```sh
git add apps/web/src/shared/api-mocks/handlers.ts \
  apps/web/src/shared/api-mocks/index.ts apps/web/src/shared/api-mocks/handlers.test.ts
git commit -m "feat(UL-461): stateful task update mocks"
```

---

### Task 6: Whole-branch verification

**Files:**

- No new product files; only small fixes if verification exposes them.

**Interfaces:**

- Consumes: all previous tasks.
- Produces: a branch ready for review/PR.

- [ ] **Step 1: Run formatting and static checks**

Run:

```sh
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
```

Expected: all PASS. If formatting fails, run `pnpm format`, inspect the diff, and amend the owning task's commit or make a small final fix commit as appropriate.

- [ ] **Step 2: Run generated-client and FSD checks**

Run:

```sh
pnpm check:api
pnpm --filter @app/web lint:fsd
```

Expected: PASS.

- [ ] **Step 3: Run the full integration suite**

Run:

```sh
pnpm services:up
DATABASE_URL=postgresql://app:app_dev_password@127.0.0.1:55432/app_ul461_test pnpm db:migrate
DATABASE_URL=postgresql://app:app_dev_password@127.0.0.1:55432/app_ul461_test \
REDIS_URL=redis://127.0.0.1:56379/2 pnpm --filter @app/api test:integration
```

Expected: PASS, not only `tasks.int-spec.ts`.

- [ ] **Step 4: Run the repository's full static verification**

Run: `pnpm check:all`  
Expected: PASS. This supersedes a bare `pnpm build`: it also covers pins, root lint/tests, product-name and Cyrillic guards, generated-api freshness and the Storybook build.

- [ ] **Step 5: Inspect the final diff**

Run in parallel:

```sh
git status --short --branch
git diff --stat origin/main...HEAD
git log --oneline origin/main..HEAD
```

Verify:

- no files under `apps/api/dist` or `apps/api/src/generated/prisma` are tracked;
- generated web files changed only through Task 4;
- every commit is scoped `UL-461`;
- the diff contains no UI implementation beyond MSW/error-dictionary support.

- [ ] **Step 6: Commit any verification fixes**

Only if needed:

```sh
git add <fixed-files>
git commit -m "fix(UL-461): close verification findings"
```

---

## Execution Notes

1. Before Task 1, invoke `superpowers:using-git-worktrees` and create the isolated branch/worktree from `origin/main`. Because `.worktrees` is not currently ignored and this plan must not edit the UL-160 branch, a sibling directory such as `../planktonic-ul461` is preferable unless the user chooses another location. The current checkout's databases may contain UL-160 branch migrations absent from `origin/main`, so do not run `migrate dev` against the shared `app` database. Create dedicated non-destructive databases once, for example:
   ```sh
   docker compose exec -T postgres psql -U app -d postgres -tc "SELECT 1 FROM pg_database WHERE datname='app_ul461_dev'" | grep -q 1 || docker compose exec -T postgres createdb -U app app_ul461_dev
   docker compose exec -T postgres psql -U app -d postgres -tc "SELECT 1 FROM pg_database WHERE datname='app_ul461_test'" | grep -q 1 || docker compose exec -T postgres createdb -U app app_ul461_test
   ```
   If those commands cannot run because the compose stack is unavailable, start it with `pnpm services:up` first. Never reset the shared dev database without explicit human approval. In the new worktree run `pnpm install --frozen-lockfile` before the first verification command.
2. Copy this plan and `docs/superpowers/specs/2026-12-08-task-patch-design.md` into that worktree before implementation if they are not already there. Commit them there only after the human partner approves the design/plan.
3. Take/assign UL-461 only with the user's agreement; pushing a branch named `feat/UL-461-…` will move the tracker ticket automatically according to the tracker rules.
