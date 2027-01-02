import { createClient } from 'redis';

/**
 * Resets the per-client quota of verification letters before a test registers an account.
 *
 * Registration's first letter spends the client's verification-letter quota (10 per 15 minutes,
 * EMAIL_VERIFICATION_LIMITS.resendPerIp), and above it the account is created without a letter.
 * Every e2e request comes from the loopback address, so one run shares one quota: once the suite
 * registers more than ten accounts, the next test waits in vain for its /verify-email letter.
 * Only those counters are deleted, and only in the e2e Redis logical database that
 * scripts/e2e.mjs passes as REDIS_URL (the same one scripts/clear-rate-limits.mjs empties).
 */
export function resetVerificationLetterQuota(): Promise<void> {
  return deleteCounters('ratelimit:email-verification:letters:ip:*');
}

/**
 * Resets every user's message-send limit (UL-417: 5 per 5 s, 60 per minute). For a test that
 * fills a feed through the API faster than a person types; call it before each filler send.
 */
export function resetMessageSendQuota(): Promise<void> {
  return deleteCounters('ratelimit:user:message.send:*');
}

/**
 * Resets every user's limit on new workspaces (UL-920: 3 per hour) and on new channels, groups and
 * projects (20 per 10 minutes). The suite creates them as the seeded owner far faster than a person
 * does; call it before a helper creates one.
 */
export async function resetCreateQuota(): Promise<void> {
  await deleteCounters('ratelimit:user:workspace.create:*');
  await deleteCounters('ratelimit:user:create:*');
}

/**
 * Resets the password-reset quota (letters per address and per client, confirm attempts per
 * client). Every e2e request comes from the loopback address, so one run shares one quota: a
 * suite that resets several passwords would otherwise hit the per-client letter limit and wait
 * in vain for the next reset letter.
 */
export function resetPasswordResetQuota(): Promise<void> {
  return deleteCounters('ratelimit:password-reset:*');
}

async function deleteCounters(pattern: string): Promise<void> {
  const url = process.env.REDIS_URL;
  if (!url) throw new Error('REDIS_URL is not set: run the browser tests through `pnpm e2e`');
  const client = createClient({ url });
  await client.connect();
  try {
    const keys: string[] = [];
    // scanIterator yields one batch of keys per iteration.
    for await (const batch of client.scanIterator({ MATCH: pattern, COUNT: 200 })) {
      keys.push(...batch);
    }
    if (keys.length > 0) await client.del(keys);
  } finally {
    client.destroy();
  }
}
