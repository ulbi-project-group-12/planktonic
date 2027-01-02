# @app/web

The web app of this project: Next.js 16 App Router, laid out with Feature-Sliced Design (FSD), with
a shadcn UI kit, Tailwind CSS 4, Vitest + Testing Library and Storybook. `next build` produces a
standalone server, which the multi-stage `Dockerfile` ships as a non-root image.

Run it from the repo root with `pnpm dev` (README "Quick start"); it serves http://localhost:3000.

## REST client and API mocks

Run `pnpm gen:api` from the repo root after changing an API contract. Orval reads the exported
OpenAPI document and writes the REST client, TanStack Query hooks, TypeScript models and MSW handlers
to `src/shared/api/generated/`. Include those files in the same PR. `pnpm check:api` compares them
with fresh output in a temporary directory, and compares `public/mockServiceWorker.js` with the
installed MSW. CI and `pnpm check:all` run the same check.

What to import from where:

| Need                                                        | Import from                                   |
| ----------------------------------------------------------- | --------------------------------------------- |
| Hooks, query keys (`get…QueryKey`), `ApiError`, model types | `@/shared/api`                                |
| Form and request validation (zod schemas)                   | `@app/contracts`                              |
| Mock handlers and response factories, `startApiMocks`       | `@/shared/api-mocks` (tests and stories only) |
| The Vitest MSW server                                       | `@/shared/api-mocks-node` (tests only)        |

Hooks work in client components only: the client accepts relative `/api/…` URLs, which a server
component cannot fetch.
`setAccessTokenProvider` is the one place that supplies the bearer token to every request.

### Errors

Hook errors are `unknown`: the body is not validated and `fetch` can fail in other ways. Three
helpers from `@/shared/api` cover what a screen needs:

- `isApiError(error)`: the api answered with an HTTP error. Network failures and aborted requests
  are not `ApiError`.
- `hasApiStatus(error, 409)`: the api answered with exactly this status.
- `getApiIssues(error)`: the api's `issues: [{ path, code, params, message }]`, or an empty list.
- `getApiErrorCode(error)`: the error's `{ code, params, message }` (`workspace.not_found`, ...).
- `useApiErrorText()`: turns an issue or an error into text in the interface language through the
  `errors.api.*` catalog; `message` in the body is only the api's English fallback (UL-452,
  `docs/i18n.md` "API errors").

A form shows each issue next to its field and keeps a general message for everything else. `path`
is a plain string and is not always a field of the form: it can be `''`, `body` or nested
(`items.0.name`), so check it before using it as a field name.

```ts
const fields = ['name', 'email', 'password', 'confirmPassword'] as const;
const isField = (path: string): path is (typeof fields)[number] =>
  (fields as readonly string[]).includes(path);

function showServerError(error: unknown) {
  const issues = getApiIssues(error);
  const matched = issues.filter((issue) => isField(issue.path));
  for (const { path, message } of matched) {
    if (isField(path)) setFieldError(path, message);
  }
  // No issue belongs to a field: network failure, 5xx, or an issue for the whole request.
  if (matched.length === 0) setFormError('Could not save. Try again.');
}
```

### QueryClient

Create it only with `createQueryClient()` from `@/shared/api`; ESLint rejects `new QueryClient`
anywhere else. Queries get two more attempts after a network failure, no answer in time or a 5xx
answer and none after a 4xx; mutations are never retried. `apiFetch` gives a request 30 s
(`RequestTimeoutError` after that); a slower endpoint passes its own `timeoutMs`. A refusal whose
body is cut off or late is still an `ApiError` with its status, except at sign-in. Tests render through `renderWithApi(<Screen />)` from
`@/shared/lib/testing`: a fresh client per test with retries off. That module and
`@/shared/api-mocks-node` are test-only, and ESLint rejects them outside `*.test.ts(x)` files.

`useEditMessage` (channel page) patches the cached newest page in place after a successful `PATCH`:
only the edited message is replaced by the server's canonical response, so order, `hasMore` and
scroll position stay. On a `409 message.version_conflict` the page is invalidated to refresh the
feed in the background, but the editor keeps its local draft and stays open.

### Mocks

`src/shared/api-mocks/handlers.ts` is the default mock of every operation. Vitest, Storybook and
the dev app all start from it. Each operation also has a generated handler and response factory per
documented status, for example `getAuthRegisterMockHandler409`.

- **Dev app.** Work on a screen without the backend:

  ```sh
  NEXT_PUBLIC_API_MOCKING=true pnpm dev --filter=@app/web
  ```

  Every REST request on every page is then served by MSW, `/prototype` included; requests without
  a handler go to the network. http://127.0.0.1:3000/api-demo shows status `ok` and instance
  `msw-demo`. Without the variable, and in production builds, nothing is mocked.

- **Vitest.** The server starts automatically and fails a test on an unhandled request. Replace a
  response for one test; the override is dropped after the test:

  ```ts
  import { getAuthRegisterMockHandler409 } from '@/shared/api-mocks';
  import { server } from '@/shared/api-mocks-node';

  server.use(getAuthRegisterMockHandler409());
  ```

- **Storybook.** A story that calls the API starts the worker in a loader and may pass its own
  handlers; see `src/_pages/api-demo/ui/api-demo-page.stories.tsx`.

Generated data comes from faker with a fixed seed, so it is the same on every run.

When updating MSW, refresh the checked-in browser worker with
`pnpm --filter @app/web exec msw init public --no-save` and refresh `public/msw-LICENSE.txt`
from the installed package's `LICENSE.md`. `pnpm check:api` fails until the worker matches.

## Layout

```
app/                 Next.js routing only: each file re-exports from src/ (layout.tsx, page.tsx)
src/_app/            app layer: root layout, metadata, global styles (styles/globals.css)
src/_pages/          pages layer: one slice per page, e.g. _pages/landing, _pages/prototype, grouped slices _pages/auth/login
src/widgets/         widgets layer (empty for now)
src/features/        features layer (empty for now)
src/entities/        entities layer (empty for now)
src/shared/ui/       the UI kit (shadcn components) and their stories
src/shared/api/      shared transport: REST client, session, the per-tab Socket.IO singleton (getSocket)
src/shared/lib/      shared helpers, e.g. cn(), uuidv7()
.storybook/          Storybook config (main.ts) and preview (loads globals.css)
```

- `app/` never holds code of its own. A route file is a one-line re-export of a page slice, so
  Next's routing folders and the FSD layers cannot clash. The layers are named `_app` and `_pages`
  for the same reason.
- Every slice and every `shared` segment exposes a public `index.ts`; import other slices only
  through it (`@/shared/ui`, `@/_pages/landing`). A layer root has no `index.ts`.
- `@/*` maps to `src/*` (`tsconfig.json` paths).

## Routes

Example slug in the tables: `my-team`. Example project key: `WEB`.

Route groups (`app/`) decide layouts and access zones. They never appear in the URL:

| Group                              | URL prefix      | Layout (`src/_app/layout`) | Who                                          |
| ---------------------------------- | --------------- | -------------------------- | -------------------------------------------- |
| `(public)`                         | none            | `PublicLayout`             | everyone: landing, invites, email checks     |
| `(auth)`                           | none            | `AuthLayout`               | guests: sign in, sign up, password reset     |
| `(app)`                            | none            | `AppLayout`                | signed-in users only (UL-140 adds the check) |
| `(app)/workspaces/[workspaceSlug]` | `/workspaces/…` | `WorkspaceLayout`          | workspace members (UL-144 adds membership)   |
| `…/projects/[projectKey]`          | `/projects/…`   | `ProjectLayout`            | project members                              |

Why `(app)` changes no URL but still has its own layout: the group gives the signed-in zone one
place for the sign-in check (UL-140) and the app shell (UL-144). How the check is done is decided
in UL-140, not here: the access token lives in client memory, so a server layout or `proxy.ts`
cannot see it until a session cookie exists (UL-141). Whatever the web app does is only a
redirect for convenience; the real check is in the API. `next` in `/login?next=…` must be an
internal path, never a full URL.

### Root and access behaviour

| Visitor                             | `/`                       | `/workspaces`                    | Other `(app)` page   |
| ----------------------------------- | ------------------------- | -------------------------------- | -------------------- |
| Guest                               | landing (UL-153)          | redirect to `/login?next=…`      | redirect to `/login` |
| Signed in, with a workspace         | redirect to `/workspaces` | list of workspaces               | page                 |
| Signed in, without a workspace      | redirect to `/workspaces` | redirect to `/workspaces/create` | page                 |
| Signed in, on `/login`, `/register` | —                         | redirect to `/workspaces`        | —                    |

The redirects are implemented in UL-140 and UL-153. Phase 3 only fixes the table.

An unverified user sees the "confirm your email" screen instead of the app; UL-158 wires that in.

### Phase 3 (stubs, UL-215)

| Path                                                                | Group      | `_pages` slice          | Owner tickets (screen, API) | Access                                          |
| ------------------------------------------------------------------- | ---------- | ----------------------- | --------------------------- | ----------------------------------------------- |
| `/`                                                                 | `(public)` | `landing`               | UL-153                      | Guest (signed in → `/workspaces`)               |
| `/register`                                                         | `(auth)`   | `auth/register`         | UL-213                      | Guest                                           |
| `/login`                                                            | `(auth)`   | `auth/login`            | UL-216, UL-140              | Guest                                           |
| `/forgot-password`                                                  | `(auth)`   | `auth/forgot-password`  | UL-754                      | Guest                                           |
| `/reset-password#…`                                                 | `(auth)`   | `auth/reset-password`   | UL-754                      | Guest with the fragment token                   |
| `/privacy`                                                          | `(public)` | `legal/privacy`         | UL-956                      | Everyone: the privacy policy                    |
| `/verify-email`                                                     | `(public)` | `verify-email`          | UL-224, UL-158              | Anyone: "confirm your email" screen             |
| `/verify-email#…`                                                   | `(public)` | `verify-email`          | UL-224, UL-158              | Anyone with token: link result                  |
| `/invite#…`                                                         | `(public)` | `invite`                | UL-220, UL-148              | Anyone (guest → sign in → back)                 |
| `/workspaces`                                                       | `(app)`    | `workspace/list`        | UL-144                      | Signed in                                       |
| `/workspaces/create`                                                | `(app)`    | `workspace/create`      | UL-218, UL-143              | Signed in                                       |
| `/workspaces/[workspaceSlug]`                                       | `(app)`    | `workspace/dashboard`   | UL-218, UL-144              | Workspace member                                |
| `/workspaces/[workspaceSlug]/members`                               | `(app)`    | `workspace/members`     | UL-221, UL-151              | Member (managing: admin+)                       |
| `/workspaces/[workspaceSlug]/settings`                              | `(app)`    | `workspace/settings`    | UL-143                      | Admin+                                          |
| `/workspaces/[workspaceSlug]/projects/create`                       | `(app)`    | `project/create`        | UL-219, UL-146              | Per permission matrix (ADR-0002)                |
| `/workspaces/[workspaceSlug]/projects/[projectKey]`                 | `(app)`    | `project/overview`      | UL-219, UL-146              | Project member                                  |
| `/workspaces/[workspaceSlug]/projects/[projectKey]/members`         | `(app)`    | `project/members`       | UL-573, UL-569–UL-572       | Project member                                  |
| `/workspaces/[workspaceSlug]/projects/[projectKey]/channels/create` | `(app)`    | `channel/create`        | UL-178                      | Per permission matrix                           |
| `/workspaces/[workspaceSlug]/channels/[channelId]`                  | `(app)`    | `channel/view`          | UL-178                      | Public: project member; private: channel member |
| `/settings/profile`                                                 | `(app)`    | `account/profile`       | UL-222, UL-155              | Signed in                                       |
| `/settings/devices`                                                 | `(app)`    | `account/devices`       | UL-223, UL-157              | Signed in                                       |
| `/settings/notifications`                                           | `(app)`    | `account/notifications` | 11 (stub now)               | Signed in                                       |
| `/settings/appearance`                                              | `(app)`    | `account/appearance`    | 6+ (stub now)               | Signed in                                       |
| `/prototype`                                                        | outside    | `prototype`             | UL-128                      | Separate                                        |

### Phases 5–13 (outline, not yet routed)

These addresses have no route and no builder in `routes.ts` yet. Add both with the screen.

| Path                                                                       | Phase |
| -------------------------------------------------------------------------- | ----- |
| `/workspaces/[workspaceSlug]/messages[/conversationId]`                    | 5     |
| `/workspaces/[workspaceSlug]/saved`                                        | 6     |
| `/workspaces/[workspaceSlug]/my-work`                                      | 9     |
| `/workspaces/[workspaceSlug]/notifications`, `…/activity`                  | 11    |
| `/workspaces/[workspaceSlug]/search`                                       | 12    |
| `/workspaces/[workspaceSlug]/projects/[projectKey]/board`                  | 9     |
| `/workspaces/[workspaceSlug]/projects/[projectKey]/tasks[/taskNumber]`     | 8     |
| `/workspaces/[workspaceSlug]/projects/[projectKey]/standups[/date]`        | 12    |
| `/workspaces/[workspaceSlug]/projects/[projectKey]/decisions[/decisionId]` | 12    |
| `/workspaces/[workspaceSlug]/projects/[projectKey]/settings[/github]`      | 9–10  |

### Decisions

- **Workspace address is the slug** (`/workspaces/my-team`), not the id. A slug is readable and
  shareable; uniqueness is enforced by the database (ADR-0003).
- **Channel address is the id** (uuid). A channel can be renamed, so its name never goes into the URL.
- **A channel sits under the workspace, not under a project**: `/workspaces/my-team/channels/<id>`.
  In the data model a channel belongs to the workspace and its project link is optional (ADR-0003),
  so a link to a channel or a message needs no project key and survives a move between projects.
  The project is shown from the channel's data. Creating a channel starts from a project, so that
  form is `…/projects/[projectKey]/channels/create`.
- **Account settings are outside any workspace** (`/settings/*`): they are the same in every
  workspace. The app shell (UL-144) has no current workspace on these pages. `/settings` itself has
  no page yet; UL-222 adds the redirect to `/settings/profile`.
- **Tokens**: invite, email confirmation and password reset tokens are the URL fragment
  (`/invite#<token>`, `/verify-email#<token>`, `/reset-password#<token>`), which reaches no server. The
  API builds the same addresses for emails; when the first email link appears (UL-158), move these paths to `packages/contracts` so web and api share one source.
- **Renaming a workspace slug**: there are no redirects from the old slug. In phase 3 the old URL
  still shows the stub, because `WorkspaceLayout` checks only the format. It returns 404 once the
  existence check lands in UL-144. Revisit with UL-143 if invite links must survive a rename.
- **Projects** are addressed by key (`WEB`) inside the workspace. The key is set at creation and never
  changes, because it is the prefix of task numbers (`WEB-123`).
- **Tasks** will be addressed by number: `WEB-123` → `…/projects/WEB/tasks/123` (phase 8).
- **Messages and threads** are query parameters of a channel: `?message=<id>`, `?thread=<id>`.

### URL rules and validation

- Workspace slug: `^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$` (lowercase, digits, inner hyphens,
  up to 40 characters). Reserved: `create`.
- Project key: `^[A-Z][A-Z0-9]{1,9}$` (`WEB`). Lowercase is not a valid key.
- Channel id: uuid.
- Schemas live in `packages/contracts` (`WorkspaceSlug`, `ProjectKey`, `ChannelId`), shared by web and api.
- A malformed slug, key or channel id returns 404 without a lookup. Unknown and forbidden
  workspaces will both return 404, so existence is not revealed; this check comes in UL-144.
  Until then, a well-formed unknown slug still shows the stub.

### Layouts and error pages

- `WorkspaceLayout` rejects a malformed slug; `ProjectLayout` rejects a malformed key;
  `ChannelPage` rejects a channel id that is not a uuid.
- `AppLayout` is a client component that chooses a shell variant from `usePathname()`:
  - `full` — header + sidebar + content, used for `/workspaces/:slug`, `/settings/*`, and every
    other `(app)` route;
  - `headonly` — header + content only, used for `/workspaces`, `/workspaces/create`,
    `/workspaces/:slug/settings` and `/workspaces/:slug/projects/create`.
    The sidebar itself reads the current workspace from `useParams().workspaceSlug` when present.
- `app/not-found.tsx` shows the 404 page for any unknown address.
- `app/error.tsx` shows the error digest, never the raw message; its "Refresh" button calls
  Next's `retry()`, which re-fetches and re-renders the segment. `app/global-error.tsx` covers
  errors in the root layout; it lives in `src/_app/global-error`, renders its own `<html>`,
  imports the global styles itself, and its button reloads the whole page (a root-layout failure
  is often a chunk of an older release that a reload replaces). Both report the error to Sentry.

## Error reporting (Sentry SDK → GlitchTip, UL-177)

`@sentry/nextjs` sends errors to self-hosted GlitchTip (ADR-0004). It is **off unless the server
has `SENTRY_DSN`**: local dev, CI and e2e send nothing.

- **Runtime config, one image.** Staging and production run the same image, so the DSN is not a
  `NEXT_PUBLIC_*` build value. `instrumentation.ts` → `sentry.server.config.ts` reads
  `SENTRY_DSN`, `SENTRY_ENVIRONMENT` (default `production`) and `APP_VERSION` (the release) when
  the server starts. The root layout writes the same values into
  `<meta name="sentry-config">`, and `instrumentation-client.ts` reads that tag before
  hydration. The DSN's public key is meant to be public; nothing else is in the tag.
- **Tunnel.** The browser posts envelopes to `/monitoring` on our own origin
  (`app/monitoring/route.ts` → `createSentryTunnelRoute` from `@sentry/nextjs/tunnel`), so ad blockers don't drop them and the
  page never talks to the GlitchTip host. The server forwards only envelopes for its own DSN
  (403 otherwise; 404 while the SDK is off), without the request's cookies.
- **What is sent.** Errors only. SDK 11 has no `sendDefaultPii`; its `dataCollection` defaults
  collect cookies, headers, bodies, query params and frame variables, so every category is off
  (the same set as the api, UL-176). `beforeSend`/`beforeBreadcrumb` strip URL queries and
  fragments and the token of invite links, and drop console breadcrumbs; the server also drops
  the Console, LocalVariables and ProcessSession integrations, the browser BrowserSession. No
  tracing (no `tracesSampleRate`: even `0` turns spans on, and the tracing code is dropped from the
  bundle), no replay. Server errors come from
  `onRequestError`; client ones from the error boundaries (`reportError`) and the SDK's global
  handlers.
- **Source maps.** `next.config.ts` uploads browser source maps only when the build has
  `SENTRY_AUTH_TOKEN` plus `SENTRY_URL`, `SENTRY_ORG`, `SENTRY_PROJECT`; then it deletes them.
  Without them no browser maps are emitted at all. The Dockerfile deletes any `*.map` left under
  `.next/static` either way, so the image never serves them. A failed upload warns and does not
  fail the build.

What GitHub needs for source maps: the secret in both environments, `staging` and `production`
([docs/server-setup.md](../../docs/server-setup.md#deploy-secrets)), and the variables at the
repository level (Settings → Secrets and variables → Actions):

| Kind     | Name                 | Value                                                                |
| -------- | -------------------- | -------------------------------------------------------------------- |
| Secret   | `SENTRY_AUTH_TOKEN`  | GlitchTip auth token with `project:releases` (Profile → Auth Tokens) |
| Variable | `SENTRY_URL`         | `https://errors.<domain>`                                            |
| Variable | `SENTRY_ORG`         | GlitchTip organization slug                                          |
| Variable | `SENTRY_WEB_PROJECT` | GlitchTip project slug of the web app                                |

`staging.yml` and `release.yml` pass them to the web image build only (a BuildKit secret, never in
a layer). Without the secret the build skips the upload silently. On the server, each stack's
`.env` sets `SENTRY_WEB_DSN` and `SENTRY_ENVIRONMENT` (docs/prod-compose.md).

## Sign-in providers

The api (`GET /api/auth/web-providers`, no secrets or nonces) is the only source of truth. The
Next server fetches it from `API_INTERNAL_URL` (empty: `http://127.0.0.1:${API_PORT}`, default
port `3001`; compose sets `http://api:3001`, never request `Host`, timeout 3 s, no Next fetch cache),
caches the validated raw answer for 60 s and renders a provider and its consent in the first HTML
only when enabled. Apple also needs
`appleWebRedirectUri` on the `getRequestOrigin` origin, checked per request after the cache.
Concurrent page views share one request. Errors or bad payloads fail closed to both `false`
(remembered for 5 s); password, email link and GitHub
still render. Web OAuth id env flags are gone. A mounted button keeps its fixed-height slot on
nonce or script errors, offering `common.actions.retry` without a reload.

## Legal texts and consent (UL-956)

`/privacy` (`_pages/legal/privacy`, texts in `messages/<locale>/legal.json`) states only what the product
does today: a change to what is stored, sent outside or deleted changes the text too. Any change of it needs
a new version at the front of `PRIVACY_POLICY_VERSIONS` in the contracts; a test holds the text's hash. The
terms (`widgets/legal-texts`) follow the same rule with `TERMS_VERSIONS`. A registration sends `SHOWN_TEXTS`
only from a place that asked: the form's checkbox and the line above the external buttons of `/register`.
`/login` informs and sends nothing.

## AI panel

The header's AI button, "Suggest tasks" in a thread (UL-410) and the summary block of a standup day
(UL-408) are rendered only where the web
server's environment has `AI_PANEL_ENABLED=true` (that exact value; `compose.prod.yml` passes it
with an empty default). Otherwise there is no button, the panel's code is not loaded and nothing
asks for a question's status. It is off everywhere until the AI spending
limits (UL-386, UL-1074) are in; then it is switched on stack by stack in the server's `.env`.

The admin's switch `ai.enabled` is the second condition. The workspace answer carries it as
`aiEnabled`, and `useAiOffered` of `entities/workspace` is `false` until the server has said `true`,
also with an api that does not send the field yet (it is then read again every 30 s). The AI button,
"Catch me up" and "Suggest tasks" keep their place empty meanwhile, so nothing moves. An open
window stays. A call refused with `ai.disabled` reads the workspace again. The standup summary
follows the server's `canGenerate`, and the workspace's AI settings are always there.

The browser tests always have it on. To see it earlier: `AI_PANEL_ENABLED=true pnpm dev`, or the
Storybook stories `widgets/AskAi` and `widgets/AiPanel`, which do not ask the flag.

## FSD lint (Steiger)

`pnpm --filter @app/web lint:fsd` runs `steiger ./src --fail-on-warnings` with the recommended
`@feature-sliced/steiger-plugin` rules: layer order, no cross-imports between slices of one layer,
public APIs. It is the required CI check `steiger`. `steiger.config.ts` has one exception:
`fsd/typo-in-layer-name` is off for `src/_app/**` and `src/_pages/**`, because of the underscore
names above. The config is lead-owned (CODEOWNERS).

## UI kit

- Components live in `src/shared/ui` and are exported from its `index.ts`: today `Button`, `Input`
  and the `Dialog` parts.
- `components.json` holds the shadcn CLI 4.23.0 config: style `radix-nova`, base colour neutral,
  Tailwind 4 with CSS variables, aliases pointing at `@/shared/ui` and `@/shared/lib`.
- To add a component, read it with `pnpm dlx shadcn@4.23.0 view <name>` and copy it into
  `src/shared/ui`. Point its `cn` import at `@/shared/lib` and its imports of other kit components
  at relative paths (`./button`). Add any new dependency to the catalog in `pnpm-workspace.yaml`
  (exact version, at least 14 days old), export the component from `index.ts`, and write its
  stories and tests.

## Styling

Tailwind CSS 4 utilities; no CSS modules or ad hoc CSS files. Use kit components and utilities.

## Design tokens

All design tokens live in `src/_app/styles/tokens/` — one file per group, imported from
`globals.css` (the single source of variables):

| File                 | Contents                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------- |
| `fonts.css`          | Onest 200/400/700 via local `@font-face` (`public/fonts`), `--font-sans`                          |
| `colors.css`         | raw palette (`:root` light, `.dark` dark) + the `--color-*` utility layer (`bg-…`, `text-…`)      |
| `shadcn-aliases.css` | shadcn theme names (`--primary`, `--muted-foreground`, `--ring`, …) pointing at the mockup tokens |
| `text-sizes.css`     | role-based text tokens (`text-caption` … `text-h1–h6`) — the default Tailwind scale is untouched  |
| `radii.css`          | `--radius-*` scale from the mockup cornerRadius                                                   |
| `breakpoints.css`    | `--breakpoint-*` — mobile is below 1024 (`desktop-s`), desktop from 1024 up                       |
| `spacings.css`       | adaptive `--space-*` scale — mobile value below 1024, desktop from 1024; `-fix` = same on both    |
| `shadows.css`        | elevation scale `shadow-elevation-1 … 6` from the mockup; Tailwind's `shadow-*` stays default     |

To add a token:

1. Add the raw variable to its group file (a new `--color-*` goes to both `:root` and `.dark`
   when it is theme-dependent; shadows and radii are theme-independent).
2. Expose it as a utility in the `@theme inline` block of the same file, e.g.
   `--color-brand-hover: var(--brand-hover);` gives `bg-brand-hover` / `text-brand-hover`.
3. Show it on the matching `shared/Design Tokens/*` Storybook page so the scale stays reviewable.

Components from `shadcn add` use the shadcn theme names (`bg-primary`, `text-muted-foreground`,
`border-input`, `ring-ring`, …). `shadcn-aliases.css` maps each of them to a mockup token, so
those components get the product look and the dark theme without edits. Our own atoms keep the
mockup names. A new mockup color that has a shadcn meaning gets an alias there too.

Spacing utilities carry an `sp-` prefix (`p-sp-s`, `gap-sp-m`, `m-sp-1xl`, …) and resolve
through the `--spacing-sp-*` namespace. The prefix keeps bare Tailwind names intact —
`max-w-2xl` / `max-w-xl` keep resolving to the default container scale. `auto` is not a
token — Tailwind has `ml-auto` / `mr-auto` / … natively.

The Storybook toolbar has a global **Theme** switch (light/dark): it toggles `.dark` on
`<html>`, so portals (modal, dropdown, select, tooltip) follow it too.
The `States` stories (and the color and type scales) render light and dark side by side
themselves, so they set `globals: { theme: 'light' }` and the switch is locked there.

## Tests and stories

- Vitest 5 with jsdom and Testing Library (`vitest.config.ts`, `vitest.setup.ts`). Put a test next
  to the code as `*.test.tsx`, and import `describe`/`it`/`expect` from `vitest` (no globals).
- Stories (CSF 3) sit next to the component as `*.stories.tsx`, titled `shared/ui/<Name>`.
  `pnpm --filter @app/web storybook` serves them on http://localhost:6006, and the required CI
  check `storybook` runs `build-storybook`. Telemetry is off.

## Scripts

| Script            | What it does                                                      |
| ----------------- | ----------------------------------------------------------------- |
| `dev`             | `next dev` on port 3000                                           |
| `build`           | `next build` (standalone output)                                  |
| `start`           | `next start -H 127.0.0.1` for a local production build            |
| `typegen`         | `next typegen` (route types; Turbo runs it before lint/typecheck) |
| `typecheck`       | `tsc --noEmit`                                                    |
| `lint`            | ESLint with the `next()` preset, `--max-warnings=0`               |
| `lint:fsd`        | Steiger FSD lint, warnings fail                                   |
| `test`            | `vitest run`                                                      |
| `storybook`       | Storybook dev server on port 6006                                 |
| `build-storybook` | Static Storybook build into `storybook-static/` (git-ignored)     |

Run them as `pnpm --filter @app/web <script>`, or through Turbo from the root (`pnpm lint`,
`pnpm typecheck`, `pnpm test`, `pnpm build`).

## Socket and connection state (UL-184)

One Socket.IO client per tab, owned by the session, not by a page:

- `ensureSocketSession()` (called once in `_app/layout/api-providers`) connects the socket when
  an access token appears (sign-in, or a session restored after a reload) and disconnects it when
  the token goes away (sign-out here or in another tab, or a session the server ended). A guest
  has no socket.
- The handshake carries the access token: `auth` is a function, so every (re)connect sends the
  token the tab holds at that moment. A refreshed token does not reconnect the socket; a sign-in
  as somebody else does.
- A refresh that fails for a moment (no network, no answer, a 5xx, a 429) is no refusal (UL-940).
  The request fails with `SessionRefreshError`, not with an `ApiError`, so pages keep their data and
  forms. The tab asks again after a pause shared by all tabs of the browser
  (`src/shared/api/refresh-pause.ts`), and the reads that failed run again once the token is there
  (a list that was being read again starts from its first page).
  A write is never repeated by itself; when the person sends it again, it may ask for the refresh
  2 s after the last failure, after a 429 `max(2 s, min(Retry-After, 30 s))`; until then it fails at
  once. A write the app sends by itself goes into `BACKGROUND_WRITES`
  (`http-client.ts`) and waits like a read.
- `__<product>_session_user` in `localStorage` names the user the refresh cookie belongs to. A
  refresh nobody pressed is not sent for another user's cookie: the tab loads the app again.
- A refresh that returns another user's token (somebody signed in from a neighbour tab without
  signing out) never reaches the tab: `refreshAccessToken` drops it and loads the app again.
- Components never call `connect()` or `disconnect()`. They add their own event listeners on
  `getSocket()` and read the state with `useConnectionStore((s) => s.state)`.
- The state is `connecting | connected | syncing | reconnecting | offline` (`ConnectionState` in
  `@app/contracts`, where each state is described). Only the transport writes it; the
  event → state table is in `src/shared/api/connection.ts`. A network loss reads
  `connected → reconnecting`, then `connected` again, or `offline` once an attempt fails; it stays
  `offline` until the socket is back.
- Socket.IO retries a lost network by itself. It does not retry a refused handshake or a socket
  the server dropped, so `src/shared/api/socket.ts` does: after `auth.unauthorized` it refreshes
  the access token and connects again (a rejected refresh ends the session), after
  `service.unavailable` or a server-side drop it retries with a delay of 1 s doubling up to 30 s.
- A handshake the server never answers is given up after `HANDSHAKE_TIMEOUT_MS` (20 s from the
  moment the transport opened; Socket.IO's own `timeout` covers opening the transport only): the
  state reads `offline` and the attempt is retried with the same backoff.
- `<ConnectionIndicator />` (`features/connection-status`) shows the state in the app header: a
  dot and text on desktop, the dot alone on a phone. It is a plain, temporary indicator; the
  banner is UL-186.

To see it: sign in and watch the header. DevTools → Network → Offline turns it `reconnecting`
(within the ping timeout if the socket was idle), then `offline` when the first retry fails; back
online it returns to `connected`. Signing out closes the WebSocket.

The open channel feed subscribes to `message:new`, `message:updated` and `message:deleted` in
`_pages/channel/view/model/messages.ts` (UL-185, UL-460). The listener is the only one on that
page and is removed on unmount; every payload is validated, events for other channels are ignored,
and the matching cached row is replaced in place so order, `hasMore` and scroll position stay.
`message:new` merges into the newest page and deduplicates by `id` and author + `clientMsgId`; a
skipped `seq` invalidates the page so a lost live event does not leave a hole until reload. Edits
and deletes carry the full server `MessageResponse` and update the cached row by `id` without a
refetch; a tombstone is final and cannot be replaced by a live copy (`isStaleCopy`).

The newest page is also read again whenever the feed opens (a cached page misses what arrived
while the channel was closed, even within `staleTime`; a first load in flight is joined, not
repeated) and on every `connect` while it is open (the first one covers a message saved before the
socket joined its rooms, a later one the events lost while offline). A refetched page is merged
with `resetFeed`, so a live message that arrived during the request is kept; the same merge keeps
edits and deletes that were applied while the page was in flight. Live delivery is at most once,
and a dropped event that was the channel's last one leaves no `seq` gap to notice, so an open feed
also refetches whenever its tab becomes visible or focused (`refetchOnWindowFocus: 'always'`, even
within `staleTime`) and every 60 s while visible (`FEED_RECOVERY_INTERVAL_MS`; a hidden tab does
not poll; ADR-0006 amendment). The seq-based catch-up is UL-186; because edits and deletes do not
change `seq`, the reconnect invalidation of active pages is what picks them up (UL-460).

The sender's own `POST` 201 goes into the same cache by the same rule, so it shows at once and
reads nothing more unless its `seq` sits above a gap (then the page is refetched).

The feed is in one of three states (`_pages/channel/view/model/feed-follow.ts`, the only place that
knows them). **Following**, it goes to its end with each new message. **Held** by a finger, its
scrollbar or a text selection, it makes no scroll of its own and counts what comes. **Left** by any
scroll up of the reader's, it keeps their place until they are back at the end, press the button or
send a message; time never brings it back. While it is held or left and more than 48 px from its end,
the "New messages" or "Back to latest messages" button is there.

`channel:removed` (ADR-0006) is handled app-wide by `useChannelAccessEvents` (`entities/channel`,
mounted in `ApiProviders` while somebody is signed in): channel lists and the lost channel refetch,
so an open channel shows its "not found or no access" state, and the lost channel's cached feed and
roster are dropped. The server has already stopped sending its messages; this only tidies the UI.

`channel:updated` (UL-465) is handled there too: the renamed, described or archived channel
refetches, and so do the workspace's project channel lists — the header, the archive badge, the
composer (disabled once archived) and the sidebar follow without a reload. A 403
`message.send_forbidden` also refetches the channel's detail, so a client that missed the event —
or talked to a channel archived without one — still turns the composer off. An event lost while
the socket was down is healed on the next `connect`, which refetches the lists and invalidates
every channel detail: only mounted queries actually fetch, so the open channel rereads itself
without a mass refetch of every cached channel.

## Prototype page (UL-128)

> Since messages need a signed-in user (UL-183) and the socket needs a token (UL-184), this
> Phase 2 page no longer works for a guest. The description below is kept as the record of the
> prototype.

`/prototype` is the client half of the Phase 2 realtime prototype. It shows:

- `Instance: <instanceId>` from `GET /api/health`: the api replica this window is bound to;
- `Connection: connecting | connected | syncing | reconnecting | offline` (UL-129, UL-130): the tab's
  `useConnectionStore` state, written only by the socket lifecycle listeners that `getSocket()`
  binds once (the event → state table is in `src/shared/api/connection.ts`). `syncing` shows from
  a connect until the feed's catch-up settles;
- the seeded channel's feed (`00000000-0000-7000-8000-000000000001`) as `#seq body` rows;
- a message input and a Send button.

How it works:

1. One Socket.IO client per tab comes from `getSocket()` (`@/shared/api`). The page connects it
   only after the health response, so the handshake carries the `io_srv` sticky cookie Traefik set
   on that response and lands on the same replica.
2. On every socket connect, the first and each reconnect, the feed catches up (UL-130, STACK
   §4.4). Connection State Recovery is off, so what the socket missed comes over REST:
   - the first time it loads the newest page (one request per connect, not a history load plus
     a catch-up);
   - after that it asks `GET …/messages?afterSeq=<seq>&limit=100`, where `<seq>` is the end of
     the feed's gapless run, not its greatest seq, and merges the page;
   - if the answer says `hasMore`, the client missed more than a page: the feed resets to the
     newest page (keeping anything newer that arrived meanwhile) instead of paging on;
   - a message that lands above a hole runs the same catch-up from below the hole. That covers a
     live `message:new` that skips a seq (41, then 43) and the user's own `POST` 201 (45 while
     42–44 never came). 43 shows at once, and 42 fills in when the page arrives. While a pass
     runs, holes wait for its end. Then up to five follow-up passes run, each only while the last
     one moved the gapless run forward or a new hole appeared during it. After a failed pass,
     holes wait for Retry or the next reconnect.

   The catch-up logic (`catchUp`, `mergeMessages`, `resetFeed`) is in `@app/contracts`, so the
   api's integration tests run the same code. Its runner (`model/feed-sync.ts`) runs one pass at a
   time. It registers with `registerCatchUp` from `@/shared/api`, and the transport, not the page,
   switches `syncing` on and off. Everything merges by `id` and sorts by `BigInt(seq)`: a message
   that arrives twice (live, in a page, as the `POST` 201) shows once. The `seq` math reads
   confirmed messages only, never unsent rows.

3. Each Send gets a UUIDv7 `clientMsgId`, clears the draft and adds a local row at the end of the
   feed with the status `Sending…` (UL-131). The `POST` 201 or `message:new`, whichever comes
   first, replaces that row by `clientMsgId`, so it shows once in any arrival order. Every request
   times out after 10 s.
   - No network, a timeout, 5xx, 408 or 429: the row stays as `Not sent: <reason>` with a Retry
     button. Retry sends the same `clientMsgId` and body, so the server's idempotency (UL-126)
     keeps one message even when the first request did arrive.
   - Any other 4xx (400, 404, 409, 413…): the row says why and `Retrying will not help.`, with no
     Retry button.
   - Unsent rows live in memory only and are lost on reload (durable storage is UL-193); nothing
     retries them automatically.
4. Every wire payload is checked with the `@app/contracts` schemas. An invalid `message:new` is
   dropped with a `console.warn`, and events for other channels are ignored. A failed or invalid
   history load (or a page with a message of another channel) shows an error with a Retry button.

The page uses relative `/api` and `/socket.io` URLs, so it works only through Traefik on one
origin. Under plain `pnpm dev` (web on `:3000`, api on `:3001`) its requests reach Next.js and
fail.

### Two-window check

1. Start the stack from the repo root (a second checkout or worktree sets its own
   `COMPOSE_PROJECT_NAME`, as the root README says):

   ```bash
   docker compose --profile realtime up -d --build
   ```

2. Apply the migrations and the seed from the host. Copy the root `.env` from `.env.example`
   first: its `DATABASE_URL` points at the compose Postgres on `127.0.0.1:55432`. Compose applies
   no migrations.

   ```bash
   pnpm db:migrate
   pnpm db:seed
   ```

3. Open http://127.0.0.1:58080/prototype in a normal window and in a private window (`58080` is
   the default `TRAEFIK_PORT`).
4. Check that the two `Instance` values differ. If they match, delete the `io_srv` cookie for
   `127.0.0.1` in one window and reload until they differ.
5. Send from each window: the message appears in the other one without a reload, in `seq` order,
   and once in the sender's own feed.
6. Connection indicator: DevTools → Network → Offline turns it `offline` (within the ping
   timeout if the socket was idle); back online it goes `connecting` → `connected`. Stopping the
   replica a window is bound to (`docker stop <project>-api-2`) turns it `offline`, then it
   reconnects to the live replica and the `Instance` value changes.
7. Catch-up: put window B offline (DevTools → Network → Offline), send five messages from A,
   bring B back online. B shows `syncing` briefly, then all five in order, once each. DevTools
   shows one `GET …/messages?afterSeq=…` for the reconnect.

After a change to the web app, rebuild only its container:

```bash
docker compose --profile realtime up -d --build web
```

## Image

`Dockerfile` builds from the repo root: a frozen pnpm install of `@app/web` and its workspace
dependencies, then `next build`. The runtime stage holds only the standalone server, `.next/static`
and `public`, runs as uid 1000, and keeps only `.next/cache` writable. The product name comes from
`@app/config/product`, and `next build` bakes it into the HTML and metadata; the `PRODUCT_NAME`
build-arg is exported as an env var for future runtime use and does not change the UI.
