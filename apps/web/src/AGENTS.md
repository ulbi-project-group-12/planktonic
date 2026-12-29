# Guide for coding agents: `apps/web`

<!-- This file lives in src/, not next to package.json: the repository git-ignores apps/web/AGENTS.md, because `next dev` writes that file. -->

Read the root [AGENTS.md](../../../AGENTS.md) first. This file adds what is specific to the Next.js
web app. Details are in the [web README](../README.md) and [docs/i18n.md](../../../docs/i18n.md); do not
copy them here.

## Structure: Feature-Sliced Design

Layers, from top to bottom: `_app` → `_pages` → `widgets` → `features` → `entities` → `shared`.

- A layer imports only from layers below it, and other slices only through their `index.ts`.
- Slices of one layer never import each other (an entity's `@x` public API is the one exception).
- `app/` is routing only: a route file re-exports or thinly wraps code from `src/`. No logic.
- Steiger (`pnpm --filter @app/web lint:fsd`) enforces this and is a required CI check.

Where does new code go?

| It is…                                                           | Put it in                  |
| ---------------------------------------------------------------- | -------------------------- |
| a whole screen                                                   | `src/_pages/<page>`        |
| a block that combines several features (sidebar, header)         | `src/widgets/<name>`       |
| one user action with its own UI (react, pin, save a decision)    | `src/features/<verb-noun>` |
| a business object and how it looks (message, task, channel)      | `src/entities/<name>`      |
| used everywhere and knows no business (kit, api client, helpers) | `src/shared/<segment>`     |

Examples to follow: `features/save-decision`, `entities/message`, `_pages/project`.

## Data and the server

- Use the generated hooks and query keys from `@/shared/api`. After a contract change run
  `pnpm gen:api` and commit `src/shared/api/generated/` in the same PR. Never write `fetch` by hand.
- Validation schemas for forms come from `@app/contracts`; do not copy them.
- Hooks work in client components only.
- A late answer must not reach the next account. A callback that writes to the cache, cookies,
  storage or a store, shows a toast or navigates after an `await` takes `getSessionStamp()` before
  the request (in `onMutate` for a mutation) and returns if it has changed, before a
  `cancelQueries` too. A request that waits (a queue of your own, a retry) checks
  `assertSessionStamp()` before it is sent; so does a mutation whose `onMutate` awaits
  (`noteSessionStamp` there, `assertNotedSession` in `mutationFn`).
- Create a client only with `createQueryClient()`; ESLint rejects `new QueryClient`.
- A mutation without a network fails at once (`networkMode: 'always'` in `createQueryClient`), so its
  window can close; reads wait for the network. A mutation that should wait too sets
  `networkMode: 'online'` with the reason (`use-task-checklist.ts`).
- Handle errors with `hasApiStatus`, `getApiIssues`, `getApiErrorCode` and `useApiErrorText`.
  Show each validation issue next to its field and a general message for everything else.
  `message` in an error body is only an English fallback.

## Realtime

- One Socket.IO client per tab, owned by the session. Components never call `connect()` or
  `disconnect()`. They add listeners on `getSocket()` and remove them on unmount.
- Read connection state with `useConnectionStore`. Only the transport writes it.
- Validate every event payload and ignore events for other channels.
- Socket delivery is **at most once**. A feed must still heal itself: merge by `seq`, refetch on a
  gap or after a reconnect. Do not treat an event as the only source of truth.
- Apply an edit or delete to the cached row by `id`; a tombstone is final.

## UI

- Take components from `@/shared/ui`. Style with Tailwind utilities and the design tokens only:
  no CSS modules, no raw colours, no new one-off selects or dialogs when the kit has one.
- Check **both themes** and the **mobile width** before you say a screen is done.
- A new kit component needs a story (`*.stories.tsx`, CSF 3) and a test. The required `storybook`
  check builds all stories.
- Make the screen usable with a keyboard: focus order, labels, and visible focus.
- Nothing may appear, vanish or change height on hydration or after a request where it moves a link
  or button: the target moves between press and release and the click is lost (UL-836). In a
  centred container a block **below** the target moves it too. Let the server decide what to
  render, or keep the block's place (`invisible`).

## Text

- Every string a person reads goes through message keys, in `messages/en` **and** `messages/ru` in
  the same PR. Code, comments, logs and commits stay in English (`pnpm check:cyrillic`).
- Never write the product name; import it from `@app/config/product`.
- Api errors are shown by code through the `errors.api.*` catalogue.

## Tests

- Vitest with jsdom and Testing Library, `*.test.ts(x)` next to the code. Import `describe`, `it`,
  `expect` from `vitest` (no globals).
- Render with `renderWithApi(<Screen />)` from `@/shared/lib/testing`. Override responses with
  `server.use(...)`: `server` comes from `@/shared/api-mocks-node` and the handlers from
  `@/shared/api-mocks`. ESLint allows `@/shared/lib/testing` and `@/shared/api-mocks-node` only in
  `*.test.ts(x)` files. Stories use `@/shared/api-mocks`.
- Test what a person sees and does, not implementation details. A bug fix comes with a test that
  fails without the fix.
- A flow that crosses two users or two tabs belongs in `e2e/` (Playwright), not here.

## Do not

- Put logic in `app/`, or import a slice's internals instead of its `index.ts`.
- Hand-edit generated files, or redeclare an api type.
- Call the socket's `connect()` from a component.
- Hard-code colours, English text or the product name.
- Weaken a lint rule or skip a test to get green CI.
