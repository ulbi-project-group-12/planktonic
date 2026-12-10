# Load tests

## A channel of 10 000 messages in the browser (UL-428)

The requirement: a channel with thousands of messages opens and scrolls without freezing. The
feed is a virtual list (react-virtuoso, UL-189) with a bounded page cache
(`CHANNEL_MESSAGES_MAX_PAGES = 10` pages of 100, `apps/web/src/_pages/channel/view/model/messages.ts`)
and the scroll rules of UL-190.

### The automated check

`e2e/tests/long-channel.spec.ts` serves a channel of 10 000 messages (the size of the UL-425 load
seed) from a mocked api, page by page, and drives the real feed with the CPU slowed down ×4:

1. Opens the channel at its newest message.
2. Presses Home until the first message is on screen: about 100 older pages. After each prepend it
   measures how far the message that was at the top moved.
3. Checks that the newest edge left the cache: the feed offers **Back to latest messages**, and
   the newest message is no longer rendered. Clicks it and expects the newest message back.

It fails when:

| Criterion                                          | Limit    |
| -------------------------------------------------- | -------- |
| Any main-thread task (Long Tasks API)              | > 200 ms |
| Rows rendered at once (`[data-index]` in the feed) | > 80     |
| Shift of the top message when a page is prepended  | > 2 px   |

Run it with the rest of the browser suite (see `e2e/README.md`):

```bash
pnpm --filter @app/e2e test tests/long-channel.spec.ts
```

The run writes its measurements as test annotations (pages requested, the most rows rendered,
the largest shift, the longest task), visible in the Playwright HTML report.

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
