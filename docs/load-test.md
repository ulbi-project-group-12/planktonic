# Load tests

## A channel of 10 000 messages in the browser (UL-428)

The requirement: a channel with thousands of messages opens and scrolls without freezing. The
feed is a virtual list (react-virtuoso, UL-189) with a bounded page cache
(`CHANNEL_MESSAGES_MAX_PAGES = 10` pages of `CHANNEL_MESSAGES_LIMIT = 50`, a 500-message window,
`apps/web/src/_pages/channel/view/model/messages.ts`) and the scroll rules of UL-190.

### The automated check

`e2e/tests/long-channel.spec.ts` serves the seeded `general` channel with 10 000 mocked messages
(the size of the UL-425 load seed), page by page, and drives the real feed with the CPU slowed
down ×4:

1. Opens the channel at its newest message, then starts recording long tasks.
2. Presses Home and holds the older page the feed asks for, records the top message, releases the
   page and measures how far that message moved once the feed has settled. In CI it walks 40
   older pages (2 000 messages, four times the cache bound); `LONG_CHANNEL_FULL=1` walks all 199
   up to message 1.
3. Checks that the newest edge left the cache: the feed offers **Back to latest messages** and the
   newest message is no longer rendered. Clicks it and expects the newest message back.

It fails when:

| Criterion                                          | Limit                                         |
| -------------------------------------------------- | --------------------------------------------- |
| Rows rendered at once (`[data-index]` in the feed) | > 80                                          |
| Shift of the top message when a page is prepended  | > 2 px                                        |
| Any main-thread task after the first load          | > 200 ms, with `LONG_CHANNEL_ENFORCE_TASKS=1` |

The longest task is recorded, not enforced, unless `LONG_CHANNEL_ENFORCE_TASKS=1`: a shared CI
runner at ×4 is not the machine the 200 ms limit is for, and `pnpm e2e` serves `next dev` locally,
whose development React is far slower. Enforce it against a release build (the stand or staging).
`scripts/e2e.mjs` sets `E2E_BASE_URL` to its own web server, so such a run calls Playwright
directly.

Run it with the rest of the browser suite (see `e2e/README.md`):

```bash
pnpm e2e tests/long-channel.spec.ts
```

The full walk against a release build:

```bash
LONG_CHANNEL_FULL=1 LONG_CHANNEL_ENFORCE_TASKS=1 E2E_BASE_URL=https://<host> \
  pnpm --filter @app/e2e exec playwright test tests/long-channel.spec.ts
```

The run writes its measurements as test annotations (older pages, the most rows rendered, the
largest shift, the longest task), visible in the Playwright HTML report.

### Not covered yet

- **Images.** Messages have no attachments until files arrive (UL-261, UL-263); the heights here
  vary by text only. When previews land, add messages with images and check the position again
  while they load.
- **The seeded channel on a real stack.** The test mocks the api, so it measures the browser
  only. The same channel from the database is `SEED_MESSAGE_COUNT=10000 pnpm db:seed:long-history`
  (UL-188) or the load seed (UL-425); the server side under load is UL-426.

### Results

| Date | Where | Longest task | Max rows | Max shift | Notes                                                                 |
| ---- | ----- | ------------ | -------- | --------- | --------------------------------------------------------------------- |
|      |       |              |          |           | Filled from the first CI run of this test and the rehearsal (UL-437). |
