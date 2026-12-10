import type { RedisClientType } from 'redis';

/**
 * Presence state in Redis (STACK §4.5, UL-237), shared by every replica. Nothing about presence
 * lives in a process: a user whose tab closed on one replica and reopened on another is one user
 * with one state.
 *
 * Two keys per user:
 * - `presence:user:{id}`, a ZSET of the user's socket ids, each scored by the moment it expires
 *   (ms, Redis clock). A live socket's replica pushes its expiry forward every heartbeat, so an
 *   entry outlives its replica by at most {@link PresenceTimings.entryTtlMs}. The user has a live
 *   socket while some score is in the future: the value is an expiry, not a flag, so the entries
 *   of a replica that died without saying so stop counting by themselves (UL-238 removes them
 *   and announces the offline).
 * - `presence:state:{id}`, a HASH of what was announced: `online` once `presence:changed online`
 *   went out, and `offlineAt` (ms, Redis clock) while the user has no live socket and waits for
 *   the grace period to pass.
 *
 * Every step is one Lua script, so two replicas changing the same user never interleave, and
 * every time comes from Redis `TIME`, so replicas with skewed clocks agree on deadlines.
 */

export interface PresenceTimings {
  /** How long a socket entry counts without a heartbeat. */
  entryTtlMs: number;
  /** The wait between the last socket closing and the `offline` announcement. */
  graceMs: number;
}

export function presenceEntriesKey(userId: string): string {
  return `presence:user:${userId.toLowerCase()}`;
}

export function presenceStateKey(userId: string): string {
  return `presence:state:${userId.toLowerCase()}`;
}

/** Redis time in ms; scripts run with effects replication (the default since Redis 7). */
const NOW = `
  local t = redis.call('TIME')
  local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
`;

/**
 * A socket is open (or still open, on a heartbeat). Adds or refreshes its entry, cancels a pending
 * offline, and returns 1 when the user was not announced online yet: the caller announces it.
 * KEYS: entries, state. ARGV: socket id, entry ttl ms.
 */
const TOUCH = `
  ${NOW}
  local ttl = tonumber(ARGV[2])
  redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
  redis.call('ZADD', KEYS[1], now + ttl, ARGV[1])
  redis.call('PEXPIRE', KEYS[1], ttl)
  redis.call('HDEL', KEYS[2], 'offlineAt')
  local announced = redis.call('HSETNX', KEYS[2], 'online', '1')
  redis.call('PEXPIRE', KEYS[2], ttl)
  return announced
`;

/**
 * A socket closed. Removes its entry; when it was the user's last live one and the user was
 * announced online, starts the grace period and returns its deadline (ms, Redis clock), else 0.
 * KEYS: entries, state. ARGV: socket id, grace ms.
 */
const RELEASE = `
  ${NOW}
  local grace = tonumber(ARGV[2])
  redis.call('ZREM', KEYS[1], ARGV[1])
  redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
  if redis.call('ZCARD', KEYS[1]) > 0 then return 0 end
  if redis.call('HEXISTS', KEYS[2], 'online') == 0 then return 0 end
  local deadline = now + grace
  redis.call('HSET', KEYS[2], 'offlineAt', deadline)
  redis.call('PEXPIRE', KEYS[2], grace * 3)
  return deadline
`;

/**
 * The grace period of a closed socket may be over. Returns 1 and forgets the user's state when the
 * user still has no live socket and the pending offline is due: the caller announces it. Returns 0
 * when a socket came back (TOUCH removed `offlineAt`), when a later close moved the deadline (that
 * close's own check announces), or when another check already announced.
 * KEYS: entries, state.
 */
const SETTLE = `
  ${NOW}
  redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
  if redis.call('ZCARD', KEYS[1]) > 0 then return 0 end
  local deadline = redis.call('HGET', KEYS[2], 'offlineAt')
  if not deadline then return 0 end
  if tonumber(deadline) > now then return 0 end
  redis.call('DEL', KEYS[2])
  return 1
`;

/** Which of the users are announced online: 1 or 0 per KEYS entry (state keys), in order. */
const ONLINE = `
  local result = {}
  for i, key in ipairs(KEYS) do
    result[i] = redis.call('HEXISTS', key, 'online')
  end
  return result
`;

export class PresenceStore {
  constructor(
    private readonly redis: Pick<RedisClientType, 'eval'>,
    private readonly timings: PresenceTimings,
  ) {}

  /** Records a live socket. True when the user just came online. */
  async touch(userId: string, socketId: string): Promise<boolean> {
    const result = await this.redis.eval(TOUCH, {
      keys: [presenceEntriesKey(userId), presenceStateKey(userId)],
      arguments: [socketId, String(this.timings.entryTtlMs)],
    });
    return result === 1;
  }

  /**
   * Forgets a closed socket. The deadline (Redis clock) when the user has no live socket left and
   * the grace period started, otherwise null.
   */
  async release(userId: string, socketId: string): Promise<number | null> {
    const result = await this.redis.eval(RELEASE, {
      keys: [presenceEntriesKey(userId), presenceStateKey(userId)],
      arguments: [socketId, String(this.timings.graceMs)],
    });
    if (typeof result !== 'number') throw new Error('Invalid presence release result');
    return result === 0 ? null : result;
  }

  /** True when the user just went offline: the grace period passed with no socket back. */
  async settle(userId: string): Promise<boolean> {
    const result = await this.redis.eval(SETTLE, {
      keys: [presenceEntriesKey(userId), presenceStateKey(userId)],
    });
    return result === 1;
  }

  /** The users among `userIds` who are online, in the given order. */
  async online(userIds: readonly string[]): Promise<string[]> {
    if (userIds.length === 0) return [];
    const result = await this.redis.eval(ONLINE, { keys: userIds.map(presenceStateKey) });
    if (!Array.isArray(result) || result.length !== userIds.length) {
      throw new Error('Invalid presence snapshot result');
    }
    return userIds.filter((_, index) => result[index] === 1);
  }
}
