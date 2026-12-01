import { createHash } from 'node:crypto';
import type { RedisClientType } from 'redis';

/** One counter: at most `limit` hits per fixed window of `windowMs`. */
export interface RateLimitBucket {
  /** Readable scope, e.g. `email-link:request:ip`. */
  scope: string;
  /** What is counted, e.g. an address or an IP. Hashed before it becomes part of a key. */
  subject: string;
  limit: number;
  windowMs: number;
}

export type RateLimitDecision = { allowed: true } | { allowed: false; retryAfterMs: number };

// All buckets are checked before any is counted, in one script, so two replicas racing on the
// same subject cannot both slip under a limit, and a refused hit costs no bucket anything.
const CONSUME = `
  local retry = 0
  for i, key in ipairs(KEYS) do
    local limit = tonumber(ARGV[i * 2 - 1])
    local count = tonumber(redis.call('GET', key) or '0')
    if count >= limit then
      local ttl = redis.call('PTTL', key)
      if ttl < 1 then ttl = tonumber(ARGV[i * 2]) end
      if ttl > retry then retry = ttl end
    end
  end
  if retry > 0 then return retry end
  for i, key in ipairs(KEYS) do
    if redis.call('INCR', key) == 1 then redis.call('PEXPIRE', key, ARGV[i * 2]) end
  end
  return 0
`;

export function bucketKey(bucket: Pick<RateLimitBucket, 'scope' | 'subject'>): string {
  const digest = createHash('sha256').update(bucket.subject).digest('hex');
  return `ratelimit:${bucket.scope}:${digest}`;
}

export class RateLimitStore {
  constructor(private readonly redis: Pick<RedisClientType, 'eval'>) {}

  async consume(buckets: readonly RateLimitBucket[]): Promise<RateLimitDecision> {
    const retry = await this.redis.eval(CONSUME, {
      keys: buckets.map(bucketKey),
      arguments: buckets.flatMap((bucket) => [String(bucket.limit), String(bucket.windowMs)]),
    });
    if (typeof retry !== 'number' || retry < 0) throw new Error('Invalid rate-limit result');
    return retry === 0 ? { allowed: true } : { allowed: false, retryAfterMs: retry };
  }
}
