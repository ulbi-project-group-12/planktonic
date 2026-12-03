# UL-188 spike artifacts — message-list virtualization

Raw measurement data for the UL-188 spike that compared **react-virtuoso** and
**@tanstack/react-virtual** on the seeded `long-history` channel (5,000 messages).
The spike's decision: **react-virtuoso** (see the PR description for the reasoning).

## Contents

```
measure.mjs         — the measurement harness, exactly as it ran (Playwright + system Chrome)
results/
  virtuoso-run-{1,2,3}.json   — three measured runs of the Virtuoso feed
  tanstack-run-{1,2,3}.json   — three measured runs of the TanStack feed
```

Each `*-run-N.json` file is one complete run of one library. All six runs used the
same scenario, page, channel, and browser.

## Experiment conditions

- **Channel**: `long-history` (id `00000000-0000-7000-8000-000000000006`), seeded with
  `pnpm db:seed:long-history` — 5,000 messages of mixed heights (short lines, long
  paragraphs, code blocks, links), `seq` gapless 1..5000.
- **Scenario** (identical for both libraries, implemented by the shared `useSpikeFeed`
  hook): open on the newest 100 messages; scrolling to the top prepends one
  `?beforeSeq=&limit=100` history page at a time.
- **Run structure**: open → 5 sequential prepends (drift measured after each) →
  programmatic 3 s scroll test → run 1 additionally walked to `seq=1` (44 more
  prepends) and verified the loaded seq list.
- **Environment**: dev build (`next dev`, Turbopack), React StrictMode double-mounting,
  headless **system Chrome 159**, viewport 1280×900, real local api + Postgres.
  One unmeasured warm-up load per library ran before the measured runs, so Turbopack
  compilation is outside the numbers.
- **Overscan asymmetry** (inherent to each API): Virtuoso `increaseViewportBy` 400 px,
  TanStack `overscan` 10 items → ~18 vs ~29 DOM rows.

## JSON fields

| Field                                       | Meaning                                                                        |
| ------------------------------------------- | ------------------------------------------------------------------------------ |
| `open.openMs`                               | mount → first paint of the newest page, ms                                     |
| `open.visibleFirstSeq/LastSeq`              | visible seq range right after open                                             |
| `open.pagesLoaded`, `open.domRows`          | history pages fetched / rows actually in DOM                                   |
| `prepends[].driftPx`                        | px the row under the viewport top moved after each prepend (0 = position held) |
| `prepends[].loadedSeqCount`                 | messages in memory after that prepend                                          |
| `afterTest.longTaskCount/TotalMs`           | main-thread tasks > 50 ms (count and sum)                                      |
| `afterTest.framesTotal/Over32ms/frameMaxMs` | rAF deltas during the 3 s scroll test                                          |
| `historyWalk`                               | run-1 only: reached seq 1, gapless, duplicates check                           |
| `consoleErrors`                             | page errors / console.error captured during the run                            |

## Reproducibility — two different claims

**Numbers: verifiable.** The six JSON files are the raw run outputs; the summary
table in the PR is derived from them and can be cross-checked field by field.
`measure.mjs` re-measures **the current page** (`/prototype/virtualization`), which
now renders only Virtuoso — re-running it repeats the Virtuoso half of the data.

**Comparison code: not reproducible.** The TanStack implementation
(`virtualization-feed-tanstack.tsx` and its `?lib=tanstack` switch) was removed
after the decision — per the ticket, spike code is a draft and only the decision
and the seed go to the product. `measure.mjs` alone cannot rerun the two-library
comparison; that code exists nowhere in git. This limitation is accepted.

## Caveats on the numbers

- Dev build + StrictMode inflate timings vs production; directionally comparable,
  not absolute.
- rAF frame deltas in headless Chrome are a smoothness proxy, not exact FPS.
- `open` on TanStack run 3 (546 ms) is an outlier vs its own median.
