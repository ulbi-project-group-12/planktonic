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
 * And one index for the sweeper (UL-238), {@link PRESENCE_INDEX_KEY}: a ZSET of the users announced
 * online, each scored by the moment their state next needs a look — the latest expiry of their
 * entries, or the grace deadline once the last socket closed. The sweeper reads only the due part
 * of it, so it never scans the keyspace.
 *
 * Every step is one Lua script, so two replicas changing the same user never interleave, and
 * every time comes from Redis `TIME`, so replicas with skewed clocks agree on deadlines.
 */

export interface PresenceTimings {
  /** How long a socket entry counts without a heartbeat. */
  entryTtlMs: number;
  /** The wait between the last socket closing and the `offline` announcement. */
  graceMs: number;
  /**
   * How long the announced state is kept without any touch. Only a safety net against keys that
   * nobody sweeps: the sweeper settles every user long before, so it is far above the entry ttl.
   */
  stateTtlMs: number;
}

/** Users announced online, scored by when their state is due for a look (ms, Redis clock). */
export const PRESENCE_INDEX_KEY = 'presence:index';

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
 * KEYS: entries, state, index. ARGV: socket id, entry ttl ms, state ttl ms, user id.
 */
const TOUCH = `
  ${NOW}
  local ttl = tonumber(ARGV[2])
  redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
  redis.call('ZADD', KEYS[1], now + ttl, ARGV[1])
  redis.call('PEXPIRE', KEYS[1], ttl)
  redis.call('HDEL', KEYS[2], 'offlineAt')
  local announced = redis.call('HSETNX', KEYS[2], 'online', '1')
  redis.call('PEXPIRE', KEYS[2], ARGV[3])
  local latest = redis.call('ZRANGE', KEYS[1], 0, 0, 'REV', 'WITHSCORES')
  redis.call('ZADD', KEYS[3], latest[2], ARGV[4])
  return announced
`;

/**
 * A socket closed. Removes its entry; when it was the user's last live one and the user was
 * announced online, starts the grace period and returns its deadline (ms, Redis clock), else 0.
 * KEYS: entries, state, index. ARGV: socket id, grace ms, state ttl ms, user id.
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
  redis.call('PEXPIRE', KEYS[2], ARGV[3])
  -- If the timer of this close is lost with its replica, the sweeper settles at the deadline.
  redis.call('ZADD', KEYS[3], deadline, ARGV[4])
  return deadline
`;

/**
 * The grace period of a closed socket may be over. Returns 1 and forgets the user's state when the
 * user still has no live socket and the pending offline is due: the caller announces it. Returns 0
 * when a socket came back (TOUCH removed `offlineAt`), when a later close moved the deadline (that
 * close's own check announces), or when another check already announced.
 * KEYS: entries, state, index. ARGV: user id.
 */
const SETTLE = `
  ${NOW}
  redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
  if redis.call('ZCARD', KEYS[1]) > 0 then return 0 end
  local deadline = redis.call('HGET', KEYS[2], 'offlineAt')
  if not deadline then return 0 end
  if tonumber(deadline) > now then return 0 end
  redis.call('DEL', KEYS[2])
  redis.call('ZREM', KEYS[3], ARGV[1])
  return 1
`;

/** The users whose state is due for a look (index score not in the future), at most ARGV[1]. */
const DUE = `
  ${NOW}
  return redis.call('ZRANGE', KEYS[1], '-inf', now, 'BYSCORE', 'LIMIT', 0, tonumber(ARGV[1]))
`;

/**
 * The sweeper's look at one due user (UL-238): drops expired entries — those of a replica that
 * died without closing its sockets — and returns 1 when the user is left without a live socket and
 * no grace period still running: the caller announces offline. Otherwise reschedules the user in
 * the index (the latest live expiry, or the running grace deadline) and returns 0. The state is
 * deleted in the same script, so when every replica sweeps the same user only one gets 1, and a
 * grace timer that fires as well finds nothing to settle.
 * KEYS: entries, state, index. ARGV: user id.
 */
const SWEEP = `
  ${NOW}
  redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
  local latest = redis.call('ZRANGE', KEYS[1], 0, 0, 'REV', 'WITHSCORES')
  if latest[2] then
    redis.call('ZADD', KEYS[3], latest[2], ARGV[1])
    return 0
  end
  if redis.call('HEXISTS', KEYS[2], 'online') == 0 then
    redis.call('ZREM', KEYS[3], ARGV[1])
    return 0
  end
  local deadline = tonumber(redis.call('HGET', KEYS[2], 'offlineAt') or '0')
  if deadline > now then
    redis.call('ZADD', KEYS[3], deadline, ARGV[1])
    return 0
  end
  redis.call('DEL', KEYS[2])
  redis.call('ZREM', KEYS[3], ARGV[1])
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
      keys: this.keys(userId),
      arguments: [
        socketId,
        String(this.timings.entryTtlMs),
        String(this.timings.stateTtlMs),
        userId.toLowerCase(),
      ],
    });
    return result === 1;
  }

  /**
   * Forgets a closed socket. The deadline (Redis clock) when the user has no live socket left and
   * the grace period started, otherwise null.
   */
  async release(userId: string, socketId: string): Promise<number | null> {
    const result = await this.redis.eval(RELEASE, {
      keys: this.keys(userId),
      arguments: [
        socketId,
        String(this.timings.graceMs),
        String(this.timings.stateTtlMs),
        userId.toLowerCase(),
      ],
    });
    if (typeof result !== 'number') throw new Error('Invalid presence release result');
    return result === 0 ? null : result;
  }

  /** True when the user just went offline: the grace period passed with no socket back. */
  async settle(userId: string): Promise<boolean> {
    const result = await this.redis.eval(SETTLE, {
      keys: this.keys(userId),
      arguments: [userId.toLowerCase()],
    });
    return result === 1;
  }

  /** Users whose state is due for the sweeper, at most `limit` of them. */
  async due(limit: number): Promise<string[]> {
    const result = await this.redis.eval(DUE, {
      keys: [PRESENCE_INDEX_KEY],
      arguments: [String(limit)],
    });
    if (!Array.isArray(result)) throw new Error('Invalid presence index result');
    return result.map(String);
  }

  /** True when the sweeper just took the user offline: no live socket and no grace running. */
  async sweep(userId: string): Promise<boolean> {
    const result = await this.redis.eval(SWEEP, {
      keys: this.keys(userId),
      arguments: [userId.toLowerCase()],
    });
    return result === 1;
  }

  private keys(userId: string): string[] {
    return [presenceEntriesKey(userId), presenceStateKey(userId), PRESENCE_INDEX_KEY];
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
