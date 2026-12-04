// UL-188 spike measurement harness, kept as it ran (see README.md). The `?lib=` switch and the
// TanStack feed were removed after the decision, so today every run measures Virtuoso.
// Usage (from tools/spike-UL-188, against `next dev` on :3000): node measure.mjs [label] [runs]
// Logs in as the seed owner, opens /prototype/virtualization, then per run:
//   1. waits for the newest page to paint → openMs + visible range
//   2. scrolls to top 5 times → one prepend each → drift per prepend
//   3. runs the in-page 3s scroll test → frame deltas
//   4. run 1 additionally walks to the start of history and verifies the seq list
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const BASE = 'http://127.0.0.1:3000';
const LIB = process.argv[2] ?? 'virtuoso';
const RUNS = Number(process.argv[3] ?? '3');
const PREPENDS = 5;
const EMAIL = 'owner@users.invalid';
const PASSWORD = 'owner-dev-password';
const OUT_DIR = 'results';
const SCROLL_TEST_WAIT_MS = 4_000;
const HISTORY_WALK_STEPS = 60;

async function login(context) {
  const page = await context.newPage();
  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
  await page.fill('input[type="email"]', EMAIL);
  await page.fill('input[type="password"]', PASSWORD);
  await page.click('button[type="submit"]');
  await page.waitForURL(/workspaces|prototype/, { timeout: 30_000 });
  await page.close();
}

const snapshot = (page) =>
  page.evaluate(() => {
    const m = window.__spikeMetrics;
    return m === undefined
      ? null
      : {
          openMs: m.openMs,
          visibleFirstSeq: m.visibleFirstSeq,
          visibleLastSeq: m.visibleLastSeq,
          domRows: m.domRows,
          pagesLoaded: m.pagesLoaded,
          prependDriftsPx: [...m.prependDriftsPx],
          longTaskCount: m.longTaskCount,
          longTaskTotalMs: m.longTaskTotalMs,
          framesTotal: m.framesTotal,
          framesOver32ms: m.framesOver32ms,
          frameMaxMs: m.frameMaxMs,
        };
  });

const scrollToTop = (page) => page.evaluate(() => window.__scrollToTop());

async function measuredRun(context, lib, runIndex) {
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('pageerror', (err) => consoleErrors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });

  await page.goto(`${BASE}/prototype/virtualization?lib=${lib}`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('[data-spike-seq]', { timeout: 60_000 });
  await page.waitForFunction(() => window.__spikeMetrics?.openMs !== undefined, null, {
    timeout: 60_000,
  });
  await page.waitForTimeout(600); // let the overlay counters (500 ms tick) settle

  const open = await snapshot(page);

  const prepends = [];
  for (let i = 0; i < PREPENDS; i++) {
    const loadedBefore = await page.evaluate(() => window.__spikeMetrics?.pagesLoaded ?? 0);
    const driftsBefore = await page.evaluate(
      () => window.__spikeMetrics?.prependDriftsPx.length ?? 0,
    );
    await scrollToTop(page);
    try {
      await page.waitForFunction(
        (n) => (window.__spikeMetrics?.pagesLoaded ?? 0) > n,
        loadedBefore,
        { timeout: 15_000 },
      );
    } catch {
      prepends.push({ ok: false, note: 'prepend fetch did not complete in 15s' });
      continue;
    }
    // One more beat for the drift rAF + DOM update.
    await page
      .waitForFunction(
        (n) => (window.__spikeMetrics?.prependDriftsPx.length ?? 0) > n,
        driftsBefore,
        {
          timeout: 10_000,
        },
      )
      .catch(() => {});
    await page.waitForTimeout(300);
    const driftsNow = await page.evaluate(() => window.__spikeMetrics?.prependDriftsPx ?? []);
    const seqs = await page.evaluate(() => window.__spikeSeqs ?? []);
    prepends.push({
      ok: true,
      driftPx: driftsNow.slice(driftsBefore).map((v) => Math.round(v * 10) / 10),
      loadedSeqCount: seqs.length,
      visibleFirstSeq: (await snapshot(page))?.visibleFirstSeq,
    });
  }

  // Scroll test via the in-page button: 3 s of programmatic scrolling, rAF deltas recorded.
  await page.evaluate(() => {
    const row = document.querySelector('[data-spike-seq]');
    if (!row) return;
    let el = row.parentElement;
    while (
      el &&
      !(
        el.scrollHeight > el.clientHeight + 50 && /auto|scroll/.test(getComputedStyle(el).overflowY)
      )
    ) {
      el = el.parentElement;
    }
    if (el) el.scrollTop = Math.max(0, el.scrollTop - 2000);
  });
  await page.getByRole('button', { name: 'Scroll test 3s' }).click();
  await page.waitForTimeout(SCROLL_TEST_WAIT_MS);

  const afterTest = await snapshot(page);

  // Run 1 only: walk to the start of history, then check the whole seq list.
  let historyWalk = null;
  if (runIndex === 1) {
    const walk = { reachedStart: false, steps: 0, stalledAt: null };
    for (let step = 0; step < HISTORY_WALK_STEPS; step++) {
      const state = await page.evaluate(() => ({
        pages: window.__spikeMetrics?.pagesLoaded ?? 0,
        seqs: window.__spikeSeqs ?? [],
      }));
      if (state.seqs[0] === '1') {
        walk.reachedStart = true;
        walk.steps = step;
        break;
      }
      await scrollToTop(page);
      try {
        await page.waitForFunction(
          (n) => (window.__spikeMetrics?.pagesLoaded ?? 0) > n,
          state.pages,
          { timeout: 15_000 },
        );
      } catch {
        walk.stalledAt = state.seqs[0] ?? null;
        break;
      }
      await page.waitForTimeout(150);
    }
    const seqs = await page.evaluate(() => window.__spikeSeqs ?? []);
    const numeric = seqs.map(Number);
    const unique = new Set(numeric);
    walk.duplicates = unique.size !== numeric.length;
    walk.minSeq = numeric.length === 0 ? null : Math.min(...numeric);
    walk.maxSeq = numeric.length === 0 ? null : Math.max(...numeric);
    walk.count = numeric.length;
    walk.gapless = numeric.every((v, i, a) => i === 0 || v === a[i - 1] + 1);
    historyWalk = walk;
  }

  const result = {
    lib,
    run: runIndex,
    open,
    prepends,
    afterTest,
    historyWalk,
    consoleErrors,
    finishedAt: new Date().toISOString(),
  };
  await page.close();
  return result;
}

// System Chrome (channel) — the Playwright CDN is geo-blocked on this machine, so no bundled
// Chromium download is possible or needed.
const browser = await chromium.launch({ headless: true, channel: 'chrome' });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });

// The scroller is the nearest scrollable ancestor of a row; identical for both libraries.
await context.addInitScript(() => {
  window.__scrollToTop = () => {
    const row = document.querySelector('[data-spike-seq]');
    if (!row) return false;
    let el = row.parentElement;
    while (
      el &&
      !(
        el.scrollHeight > el.clientHeight + 50 && /auto|scroll/.test(getComputedStyle(el).overflowY)
      )
    ) {
      el = el.parentElement;
    }
    if (!el) return false;
    el.scrollTop = 0;
    return true;
  };
});

await login(context);

// Warm-up: one unmeasured load per lib so Turbopack compilation is out of every measured run.
const warm = await context.newPage();
await warm.goto(`${BASE}/prototype/virtualization?lib=${LIB}`, { waitUntil: 'domcontentloaded' });
await warm.waitForSelector('[data-spike-seq]', { timeout: 60_000 });
await warm.close();

const results = [];
for (let run = 1; run <= RUNS; run++) {
  console.log(`--- ${LIB} run ${run}`);
  results.push(await measuredRun(context, LIB, run));
}

mkdirSync(OUT_DIR, { recursive: true });
const file = `${OUT_DIR}/${LIB}-${Date.now()}.json`;
writeFileSync(file, JSON.stringify(results, null, 2));
console.log(`saved ${file}`);
for (const r of results) {
  console.log(
    `run ${r.run}: open=${r.open?.openMs?.toFixed(0)}ms drifts=${JSON.stringify(r.prepends.map((p) => p.driftPx))} lt=${r.afterTest?.longTaskCount}/${r.afterTest?.longTaskTotalMs?.toFixed(0)}ms frames=${r.afterTest?.framesTotal}(${r.afterTest?.framesOver32ms} over32) errors=${r.consoleErrors.length}${r.historyWalk ? ` walk=${JSON.stringify(r.historyWalk)}` : ''}`,
  );
}

await browser.close();
