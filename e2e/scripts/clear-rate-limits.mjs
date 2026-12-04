// Deletes the fixed-window rate-limit counters of the e2e Redis logical database, so a rerun is
// not throttled by the registrations and letters of the previous one: every local run shares the
// loopback client IP, and a fixed window would otherwise fill up after a handful of runs. Only
// the dedicated e2e logical database (REDIS_URL here) is touched, and only its ratelimit keys —
// the developer's shared dev data lives in another logical database.
import { createClient } from 'redis';

const url = process.env.REDIS_URL;
if (!url) throw new Error('REDIS_URL is not set');

const client = createClient({ url });
await client.connect();
try {
  const keys = [];
  // scanIterator yields one batch of keys per iteration.
  for await (const batch of client.scanIterator({ MATCH: 'ratelimit:*', COUNT: 200 })) {
    keys.push(...batch);
  }
  if (keys.length > 0) await client.del(keys);
  console.log(`e2e rate-limit counters cleared: ${keys.length}`);
} finally {
  client.destroy();
}
