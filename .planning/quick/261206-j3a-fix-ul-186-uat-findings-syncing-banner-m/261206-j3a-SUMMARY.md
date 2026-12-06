---
phase: quick-261206-j3a
plan: 01
subsystem: web
tags: [connection-banner, channel-feed, tanstack-query, i18n, UL-479]
requires: [UL-186]
provides:
  - "SYNCING_MIN_VISIBLE_MS (800 ms) presentation-only hold of the Syncing banner"
  - "Visible loading, offline/error + Retry states for a channel feed without data"
affects:
  - apps/web/src/features/connection-status
  - apps/web/src/_pages/channel/view
key-files:
  modified:
    - apps/web/src/features/connection-status/ui/connection-banner.tsx
    - apps/web/src/features/connection-status/ui/connection-banner.test.tsx
    - apps/web/src/features/connection-status/index.ts
    - apps/web/src/_pages/channel/view/model/reconnect-sync.test.tsx
    - apps/web/src/_pages/channel/view/ui/channel-messages.tsx
    - apps/web/src/_pages/channel/view/ui/channel-view.test.tsx
    - apps/web/messages/en/chat.json
    - apps/web/messages/ru/chat.json
decisions:
  - "Syncing hold lives only in the banner (useSyncingHold); connection.ts is byte-identical to origin/main"
  - "A first load paused by TanStack Query (offline) falls into the existing loadFailed + Retry branch with an offline hint"
status: complete
commits: 2
plan_head_before: 193ebd282220f1a6c22a099acdfee180c2c8b4db
plan_head_after: 96a4ad3dacfc72c32ed09198b41341e8d976918c
actuals:
  tokens: 20000
  tasks: 2
  commits: 2
completed: 2026-12-06
---

# Quick 261206-j3a: UL-186 UAT findings (UL-479) Summary

A reconnect's "Syncing..." banner now stays at least 800 ms, and a channel feed with no data shows a visible spinner, or an error state with Retry (plus an offline hint).

## Commits

- `d4b602c` fix(web): keep the syncing banner visible after a reconnect (UL-479)
- `96a4ad3` fix(web): show loading and retry for a channel feed without data (UL-479)

## What changed

**Task 1, banner hold.** `connection-banner.tsx` exports `SYNCING_MIN_VISIBLE_MS = 800` and a private `useSyncingHold` hook (render-time derived state plus a timeout in an effect, like `useGraceOver`). A syncing the reader can see (not the hidden session-start one) starts the hold; while the real state is `connected` and the hold is on, the banner shows `syncing`. `reconnecting`, `offline` and `connecting` end the hold in the same render, so a later `connected` never brings back a stale syncing. The `role="status"` div stays mounted. `connection.ts` is untouched. The constant is exported through the feature's `index.ts`.

**Task 2, feed without data.** In `channel-messages.tsx`: the loading branch now requires `!isPaused` and shows a centered `Spinner` (size l) with the text "Loading messages" instead of three nearly invisible skeleton bars (`Skeleton` import removed). The error branch is unchanged except for an offline hint when `isPaused` (a paused first load now reaches it instead of sitting in the loading branch forever). The Virtuoso branch shows, above outgoing-only rows without history, a small spinner while fetching or a "Retry loading messages" button. New key `chat.feed.offlineHint` in EN and RU.

## Tests

- `connection-banner.test.tsx`: updated the "empties once synced" test to the hold; added fake-timer tests for the fast catch-up (held to 800 ms, same status element), a long catch-up (no delay), reconnecting/offline override with no stale syncing (it.each), silent session start, mount-in-syncing hold.
- `reconnect-sync.test.tsx`: after the catch-up the banner still reads "Syncing...", then empties within `SYNCING_MIN_VISIBLE_MS + 1000`.
- `channel-view.test.tsx` new block "feed without loaded messages (UL-479)": loading spinner and text; network failure + Retry in RU; offline pause (production retry policy) with hint and auto-resume on reconnect; outgoing rows with loading indicator; outgoing rows with "Retry loading messages".

## Verification

- `pnpm --filter @app/web lint`: clean
- `pnpm --filter @app/web lint:fsd`: no problems
- `pnpm --filter @app/web typegen && typecheck`: clean
- `pnpm --filter @app/web test`: 132 files, 1719 tests passed
- `git diff --quiet origin/main -- apps/web/src/shared/api/connection.ts`: exit 0
- Plan greps: `SYNCING_MIN_VISIBLE_MS` in banner (non-comment) 3, in index.ts 1; `isPaused` 2, `retryLoad` 1 in channel-messages.tsx; `offlineHint` 1 in each of EN/RU.

The manual DevTools check (offline / slow-3G in a browser) was skipped; the orchestrator verifies it in a browser.

## Deviations from Plan

**1. [Rule 1 - Bug in plan assumption] The first connect in reconnect-sync.test.tsx also holds.**
- That test fires `connect` without an `open` event, so `sessionStarting` is false and its first syncing counts as a reconnect's syncing, which the hold now keeps for 800 ms. The plan only listed the later assertion. The earlier "empty right after the first connect" assertion now uses the same `waitFor` with `SYNCING_MIN_VISIBLE_MS + 1000` timeout.
- Commit: d4b602c

**2. [Rule 3 - test robustness] "failing" flag instead of `{ once: true }` for network-failure tests.**
- A catch-up invalidation right after mount refetches the feed once, so a `once` failure is consumed and the second read succeeds. The network-failure and outgoing-rows-failed tests use a `failing` flag that is cleared before clicking Retry, and wait with `waitFor` for the settled error screen (the error and loading states swap while the refetch runs, which detached the element under a plain `findBy*` in a parallel run).
- Commit: 96a4ad3

No RED run was captured for Task 1 before implementing (the hold tests were written together with the implementation; the pre-existing reconnect-sync assertion failing on the new code confirmed the behavior change). For Task 2, four of five new tests failed on the old component before the change; the RU network-failure test already passed (regression coverage).

## Known Stubs

None.

## Threat Flags

None.

## Self-Check: PASSED

- All 8 listed files exist and are committed; commits `d4b602c` and `96a4ad3` are on the branch.
