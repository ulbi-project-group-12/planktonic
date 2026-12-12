# Guide for coding agents: `packages/contracts`

Read the root [AGENTS.md](../../AGENTS.md) first. This package is the single source of truth for
what web, api and the native apps agree on. A mistake here breaks every client, so change it
slowly and in small steps.

## What lives here

- zod schemas for REST bodies and responses, one file per area (`message.ts`, `task.ts`, …).
- The Socket.IO event types (`realtime.ts`, `ServerToClientEvents`).
- Every api error code with its English fallback text (`errors.ts`, `ERROR_MESSAGES`).
- Branded identifiers (`ChannelId`, `ProjectKey`, `TicketKey`) so that ids of different kinds
  cannot be swapped by mistake.

## Rules

- **Add, do not rename.** A schema field, error code or event is a public contract. A rename or a
  removal needs a plan for every client, including the native apps, which may be older than the
  server. Prefer a new optional field.
- **Error codes** are added to `ERROR_MESSAGES` first, then thrown from the api, then added to the
  web dictionaries (`messages/en`, `messages/ru`) in the same PR.
- **Brand new ids.** Give a new kind of id a brand (`z.uuid().brand<'…'>()`) instead of a plain
  string.
- **Validate at the edge, trust inside.** The api validates input with these schemas; web uses
  the same schemas for forms. Do not write a second, slightly different validator.
- Keep schemas free of business rules that need the database. Those belong in the api service.
- No imports from `apps/*`.

## After you change a schema

1. Add or update a test next to it (`*.test.ts`): a valid case, an invalid case, and the edge you
   just changed.
2. `pnpm --filter @app/contracts build`, then `pnpm gen:api`. Run `pnpm gen:mobile` when you can
   (it needs macOS with Xcode and Docker); if you cannot, say so in the PR.
3. Commit the generated files in the same PR. CI compares them with fresh output.

## Do not

- Edit generated clients by hand.
- Loosen a schema (`z.any()`, a plain `z.string()` for an id) to silence a type error.
- Reuse one error code for two different situations.
