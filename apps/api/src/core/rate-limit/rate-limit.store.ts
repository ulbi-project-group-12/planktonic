import { createHash, randomUUID } from 'node:crypto';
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

// A limit that counts failures only: the attempt is counted up front, atomically with the check
// (as CONSUME), so parallel attempts cannot slip under the limit; a success gives its hit back.
// Each window carries a generation (`<key>:gen`, set when the window opens, with the same TTL),
// and the script returns it, so the give-back can only ever touch the window it was counted in:
// once that window has expired, a later window's failures stay counted.
const CONSUME_ATTEMPT = `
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
  if retry > 0 then return { retry } end
  local generation = ARGV[#KEYS * 2 + 1]
  local result = { 0 }
  for i, key in ipairs(KEYS) do
    local genKey = key .. ':gen'
    if redis.call('INCR', key) == 1 then
      redis.call('PEXPIRE', key, ARGV[i * 2])
      redis.call('SET', genKey, generation, 'PX', ARGV[i * 2])
    elseif redis.call('EXISTS', genKey) == 0 then
      local ttl = redis.call('PTTL', key)
      if ttl < 1 then ttl = tonumber(ARGV[i * 2]) end
      redis.call('SET', genKey, generation, 'PX', ttl)
    end
    result[i + 1] = redis.call('GET', genKey)
  end
  return result
`;

// Gives one hit back to each bucket whose window is still the one of the receipt.
const RELEASE_ATTEMPT = `
  for i, key in ipairs(KEYS) do
    if redis.call('GET', key .. ':gen') == ARGV[i] then
      local count = tonumber(redis.call('GET', key) or '0')
      if count > 0 then redis.call('DECR', key) end
    end
  end
  return 0
`;

/** Which windows an attempt was counted in: what {@link RateLimitStore.release} gives back to. */
export interface AttemptReceipt {
  keys: string[];
  generations: string[];
}

export type AttemptDecision =
  { allowed: true; receipt: AttemptReceipt } | { allowed: false; retryAfterMs: number };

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

  /** Counts an attempt like {@link consume} and returns the receipt a success releases. */
  async consumeAttempt(buckets: readonly RateLimitBucket[]): Promise<AttemptDecision> {
    const keys = buckets.map(bucketKey);
    const result = await this.redis.eval(CONSUME_ATTEMPT, {
      keys,
      arguments: [
        ...buckets.flatMap((bucket) => [String(bucket.limit), String(bucket.windowMs)]),
        randomUUID(),
      ],
    });
    if (!Array.isArray(result) || typeof result[0] !== 'number') {
      throw new Error('Invalid rate-limit result');
    }
    const [retry, ...generations] = result as [number, ...unknown[]];
    if (retry > 0) return { allowed: false, retryAfterMs: retry };
    if (generations.length !== keys.length || !generations.every((g) => typeof g === 'string')) {
      throw new Error('Invalid rate-limit result');
    }
    return { allowed: true, receipt: { keys, generations } };
  }

  /** Gives the attempt back, only to the windows it was counted in. */
  async release(receipt: AttemptReceipt): Promise<void> {
    await this.redis.eval(RELEASE_ATTEMPT, { keys: receipt.keys, arguments: receipt.generations });
  }
}
