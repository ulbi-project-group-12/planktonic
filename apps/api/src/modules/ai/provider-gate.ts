import { Logger, type OnApplicationShutdown } from '@nestjs/common';
import { createClient, type RedisClientType } from 'redis';
import type { SettingsService } from '../../core/settings/settings.service.js';
import { AI_PRIORITY, type AiPriority } from './ai-priority.js';

/** The key of the shared free chat model. Own keys add theirs (UL-537). */
export const AI_CHAT_GATE_KEY = 'chat:shared';

/** The key of the embedding model (UL-387). Its day window counts tokens. */
export const AI_EMBED_GATE_KEY = 'embed:shared';

/**
 * The part of the daily limit background jobs may use; the rest stays for people. A reserve by
 * estimate: a call is checked with its estimated cost, and one that turns out dearer may go over
 * the bound. Background calls then wait until the day ends.
 */
export const AI_BACKGROUND_DAY_SHARE = 0.8;

/** A provider pause longer than this means its daily quota is spent. */
export const AI_DAY_PAUSE_MS = 5 * 60_000;

const BACKOFF_BASE_MS = 1_000;
const BACKOFF_CAP_MS = 60_000;
const BACKOFF_TTL_MS = 5 * 60_000;
const HUNG_BASE_MS = 30_000;
/** Less than {@link AI_DAY_PAUSE_MS}: a longer pause would spend the day. */
const HUNG_CAP_MS = 4 * 60_000;
/** Longer than the longest pause and the call after it. */
const HUNG_TTL_MS = 15 * 60_000;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const REDIS_TIMEOUT_MS = 2_000;

/** Within a window the requests that wake for it do so one after another, over this time. */
const TURN_SPREAD_MS = 250;

/** How long a job sleeps that may take no slot at all: only an admin's change can help it. */
const NO_SHARE_WINDOWS = 10;

/** `models`: every model is overloaded, the key itself is free. Only the model chain says so. */
export type ProviderGateReason = 'minute' | 'day' | 'cooldown' | 'models';

export type ProviderGateDecision =
  | {
      allowed: true;
      /** The UTC day a `cost` was reserved in; {@link ProviderGate.settle} takes it back. */
      day?: number;
      /** Of a `peek`: how many calls are left now, and when the next minute window starts. */
      room?: { left: number; nextWindowInMs: number };
    }
  | ({ allowed: false } & ProviderGateRefusal);

export interface ProviderGateRefusal {
  reason: ProviderGateReason;
  retryInMs: number;
  /** For `day` and `cooldown`: when it ends (epoch ms, by Redis' clock). */
  resetAt?: number;
}

/** The call was not sent (or the provider answered 429): run it again after `retryInMs`. */
export class ProviderGateBusyError extends Error {
  readonly retryInMs: number;
  readonly reason: ProviderGateReason;
  /** The closed gate, or null for a wait for overloaded models, which no release ends. */
  readonly key: string | null;

  constructor({ retryInMs, reason }: ProviderGateRefusal, key: string | null = AI_CHAT_GATE_KEY) {
    super(`AI provider gate: busy (${reason})`);
    this.name = 'ProviderGateBusyError';
    this.retryInMs = retryInMs;
    this.reason = reason;
    this.key = key;
  }
}

/** What a release ended. */
export interface ProviderPause {
  /** How long the pause would have lasted; 0 without one. */
  pauseMs: number;
  /** The pause was so long that the whole day counted as spent. */
  daySpent: boolean;
}

/** Redis did not answer, so nothing may be sent: the job fails as retryable. */
export class ProviderGateUnavailableError extends Error {
  constructor(options?: ErrorOptions) {
    super('AI provider gate: Redis is unavailable', options);
    this.name = 'ProviderGateUnavailableError';
  }
}

export interface AiSharedLimits {
  rpm: number;
  /** Per UTC day: requests, or tokens for a key whose calls name a `cost`. */
  rpd: number;
  backgroundShare: number;
}

/** For a key with limits of its own; without them a call counts as one against the setting. */
export interface ProviderGateOptions {
  /** Used instead of the setting `ai.shared_limits`. */
  limits?: AiSharedLimits;
  /** What the call adds to the day window (an estimate in tokens); the minute counts requests. */
  cost?: number;
}

export interface GateLimits {
  background: boolean;
  /** All priorities together. */
  rpm: number;
  rpd: number;
  /** What background jobs may use of them; 0 only when the admin set their share to 0. */
  backgroundRpm: number;
  backgroundRpd: number;
}

/** Whether `next` lets more calls through than `before` in any of its windows. */
export function isRaised(before: AiSharedLimits, next: AiSharedLimits): boolean {
  const [old, now] = [before, next].map((limits) => gateLimits(limits, AI_PRIORITY.BACKGROUND)) as [
    GateLimits,
    GateLimits,
  ];
  return (['rpm', 'rpd', 'backgroundRpm', 'backgroundRpd'] as const).some(
    (limit) => now[limit] > old[limit],
  );
}

export function gateLimits(limits: AiSharedLimits, priority: AiPriority): GateLimits {
  const { rpm, rpd, backgroundShare } = limits;
  const share = (total: number, part: number) =>
    part === 0 ? 0 : Math.max(1, Math.floor(total * part));
  return {
    background: priority >= AI_PRIORITY.BACKGROUND,
    rpm,
    rpd,
    backgroundRpm: share(rpm, backgroundShare),
    backgroundRpd: share(rpd, AI_BACKGROUND_DAY_SHARE),
  };
}

/** `Retry-After` in seconds or as an HTTP date, in ms; undefined when it names no wait. */
export function parseRetryAfter(value: string | null | undefined, now: number): number | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  const ms = /^\d+(\.\d+)?$/.test(text) ? Number(text) * 1000 : Date.parse(text) - now;
  return Number.isFinite(ms) && ms > 0 ? Math.min(Math.ceil(ms), DAY_MS) : undefined;
}

/** The pause after a call that ran into its time limit: 30 s, 1 min, 2 min, 4 min; `step` counts from 1. */
export function hungPauseMs(step: number): number {
  return Math.min(HUNG_CAP_MS, HUNG_BASE_MS * 2 ** Math.max(0, step - 1));
}

/** Exponential backoff with full jitter: up to 1 s, 2 s, 4 s … 60 s; `step` counts from 1. */
export function backoffMs(step: number, random: () => number = Math.random): number {
  const ceiling = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, step - 1));
  return Math.max(1, Math.ceil(random() * ceiling));
}

/*
 * Fixed windows, counted by Redis' own clock so that replicas with skewed clocks agree. A call is
 * counted only when the day, the cooldown and the minute all let it through, so a refused one
 * spends nothing. The day is the UTC day: our counter and our rule. The provider's own reset time
 * is not verified, and its 429 is handled by the cooldown anyway.
 *
 * KEYS[1] cooldown. ARGV: prefix, consume, background, rpm, rpd, background rpm, background rpd,
 * minute window ms, day cost. The window keys are built from Redis' clock (no Redis Cluster here).
 */
const GATE_SCRIPT = `
  local prefix = ARGV[1]
  local consume = ARGV[2] == '1'
  local background = ARGV[3] == '1'
  local window = tonumber(ARGV[8])
  local cost = tonumber(ARGV[9])
  local time = redis.call('TIME')
  local now = time[1] * 1000 + math.floor(time[2] / 1000)
  local day = math.floor(now / ${String(DAY_MS)})
  local reset = (day + 1) * ${String(DAY_MS)}
  local slot = math.floor(now / window)
  local dayKey = prefix .. ':d:' .. day
  local minuteKey = prefix .. ':m:' .. slot
  local function count(key) return tonumber(redis.call('GET', key) or '0') end

  local cooldown = redis.call('PTTL', KEYS[1])
  if redis.call('EXISTS', prefix .. ':out:' .. day) == 1 or count(dayKey) + cost > tonumber(ARGV[5])
    or (background and count(dayKey .. ':bg') + cost > tonumber(ARGV[7])) then
    -- A long provider pause may outlast the day.
    local free = math.max(reset, now + cooldown)
    return { 'day', free - now, free }
  end
  if cooldown > 0 then return { 'cooldown', cooldown, now + cooldown } end
  if count(minuteKey) >= tonumber(ARGV[4])
    or (background and count(minuteKey .. ':bg') >= tonumber(ARGV[6])) then
    return { 'minute', (slot + 1) * window - now, 0 }
  end
  if consume then
    local function add(key, amount, ttl)
      if redis.call('INCRBY', key, amount) == amount then redis.call('PEXPIRE', key, ttl) end
    end
    add(minuteKey, 1, window * 2)
    add(dayKey, cost, ${String(DAY_MS * 2)})
    if background then
      add(minuteKey .. ':bg', 1, window * 2)
      add(dayKey .. ':bg', cost, ${String(DAY_MS * 2)})
    end
  end
  if consume then return { 'ok', 0, day } end
  local left = math.min(tonumber(ARGV[4]) - count(minuteKey), tonumber(ARGV[5]) - count(dayKey))
  if background then
    left = math.min(left, tonumber(ARGV[6]) - count(minuteKey .. ':bg'),
      tonumber(ARGV[7]) - count(dayKey .. ':bg'))
  end
  return { 'ok', (slot + 1) * window - now, day, left }
`;

// ARGV: prefix, background, delta, day ('' for today). A counter never goes below 0.
const SETTLE_SCRIPT = `
  local delta = tonumber(ARGV[3])
  local day = ARGV[4]
  if day == '' then day = math.floor(redis.call('TIME')[1] * 1000 / ${String(DAY_MS)}) end
  local function adjust(key)
    local stored = redis.call('GET', key)
    local value = math.max(0, tonumber(stored or '0') + delta)
    if stored then
      redis.call('SET', key, value, 'KEEPTTL')
    else
      redis.call('SET', key, value, 'PX', ${String(DAY_MS * 2)})
    end
  end
  local dayKey = ARGV[1] .. ':d:' .. day
  adjust(dayKey)
  if ARGV[2] == '1' then adjust(dayKey .. ':bg') end
  return 0
`;

// KEYS[1] cooldown; ARGV: prefix, pause ms. A shorter pause never cuts a longer one.
const COOLDOWN_SCRIPT = `
  local pause = tonumber(ARGV[2])
  if redis.call('PTTL', KEYS[1]) < pause then redis.call('SET', KEYS[1], '1', 'PX', pause) end
  if pause > ${String(AI_DAY_PAUSE_MS)} then
    local time = redis.call('TIME')
    local now = time[1] * 1000 + math.floor(time[2] / 1000)
    local day = math.floor(now / ${String(DAY_MS)})
    redis.call('SET', ARGV[1] .. ':out:' .. day, '1', 'PX', (day + 1) * ${String(DAY_MS)} - now)
  end
  return 0
`;

const BACKOFF_SCRIPT = `
  local step = redis.call('INCR', KEYS[1])
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  return step
`;

// KEYS[1] cooldown, KEYS[2] backoff, KEYS[3] epoch; ARGV: prefix. Answers what it ended. The counters
// stay: the limits hold.
const RELEASE_SCRIPT = `
  local out = ARGV[1] .. ':out:' .. math.floor(redis.call('TIME')[1] * 1000 / ${String(DAY_MS)})
  local pause = { math.max(0, redis.call('PTTL', KEYS[1])), redis.call('EXISTS', out) }
  redis.call('DEL', KEYS[1], KEYS[2], out)
  redis.call('INCR', KEYS[3])
  return pause
`;

const CLEAR_SCRIPT = `return redis.call('DEL', KEYS[1], KEYS[2])`;

/**
 * The provider's limits (UL-539), shared by every process through Redis: requests per minute and
 * per day (tokens per day for embeddings, UL-387), the background share of both, and a pause after
 * a 429. `AiProvider` and `AiEmbedder` take a slot for every call; the processor only looks
 * (`peek`) before it starts a job.
 *
 * There are no concurrency slots to give back: a slot is a count in a window that expires, so a
 * worker that dies holding one leaks nothing.
 */
export class ProviderGate implements OnApplicationShutdown {
  private readonly logger = new Logger(ProviderGate.name);
  private connection?: { client: RedisClientType; ready: Promise<unknown> };
  private readonly windowMs: number;

  constructor(
    private readonly redisUrl: string,
    private readonly settings: Pick<SettingsService, 'get'>,
    /** Tests only: a window no real minute boundary can cross. */
    options: { windowMs?: number } = {},
  ) {
    this.windowMs = options.windowMs ?? MINUTE_MS;
  }

  /** Takes a slot for one call, or says why and for how long it may not be sent. */
  acquire(
    key: string,
    priority: AiPriority,
    options: ProviderGateOptions = {},
  ): Promise<ProviderGateDecision> {
    return this.check(key, priority, true, options);
  }

  /** The same answer without taking anything. */
  peek(
    key: string,
    priority: AiPriority,
    options: ProviderGateOptions = {},
  ): Promise<ProviderGateDecision> {
    return this.check(key, priority, false, options);
  }

  /**
   * Corrects a day reservation once the real cost is known: `delta` is actual minus reserved, `day`
   * comes from the decision, as the call may have crossed midnight. A failed call is not settled:
   * the provider may have counted it. Never throws: the answer is already here and is worth more
   * than an exact count.
   */
  async settle(key: string, priority: AiPriority, delta: number, day?: number): Promise<void> {
    if (delta === 0) return;
    try {
      await this.run((client) =>
        client.eval(SETTLE_SCRIPT, {
          keys: [],
          arguments: [
            prefix(key),
            priority >= AI_PRIORITY.BACKGROUND ? '1' : '0',
            String(delta),
            day === undefined ? '' : String(day),
          ],
        }),
      );
    } catch {
      this.logger.warn(`AI provider usage of ${key} was not corrected`);
    }
  }

  /** A rough wait for the request at `position` in the queue; undefined when unknown. */
  async estimateWaitMs(
    key: string,
    priority: AiPriority,
    position: number,
  ): Promise<number | undefined> {
    const limits = gateLimits(this.settings.get('ai.shared_limits'), priority);
    const perWindow = limits.background ? limits.backgroundRpm : limits.rpm;
    let decision: ProviderGateDecision;
    try {
      decision = await this.peek(key, priority);
    } catch {
      return undefined;
    }
    if (perWindow === 0) return undefined;
    const byPosition = Math.ceil(position / perWindow) * this.windowMs;
    return decision.allowed || decision.reason === 'minute'
      ? byPosition
      : Math.max(byPosition, decision.retryInMs);
  }

  /**
   * How long after a window starts the request at `place` (from 1) of the line wakes, so that each
   * window is asked for by those it has room for, the one that has waited longest first. An estimate:
   * a run may take more than one slot, and who finds none gets a new place.
   */
  turnMs(priority: AiPriority, place: number): number {
    const limits = gateLimits(this.settings.get('ai.shared_limits'), priority);
    const perWindow = limits.background ? limits.backgroundRpm : limits.rpm;
    if (perWindow === 0) return NO_SHARE_WINDOWS * this.windowMs;
    const before = Math.max(0, place - 1);
    const order = ((before % perWindow) + Math.random()) / perWindow;
    return Math.floor(before / perWindow) * this.windowMs + Math.floor(order * TURN_SPREAD_MS);
  }

  /**
   * Changes whenever those who wait for `key` are to ask again; null when Redis does not say. Read
   * before the gate is asked and again once the job sleeps (`sleepAtGate`), it shows a release that
   * came between the two.
   */
  async epoch(key: string): Promise<string | null> {
    try {
      return (await this.run((client) => client.get(epochKey(key)))) ?? '0';
    } catch {
      return null;
    }
  }

  /**
   * Ends the provider's pause of `key` in one step, with the spent day it stands for. What was
   * counted stays counted, and the provider's next 429 pauses again. Sleeping jobs do not wake by
   * it: see `AiGateWaiters`. Returns the pause it ended.
   */
  async release(key: string): Promise<ProviderPause> {
    const reply = await this.run((client) =>
      client.eval(RELEASE_SCRIPT, {
        keys: [`${prefix(key)}:cooldown`, `${prefix(key)}:backoff`, epochKey(key)],
        arguments: [prefix(key)],
      }),
    );
    const [pauseMs, out] = reply as [number, number];
    return { pauseMs, daySpent: out === 1 };
  }

  /** Tells those who wait for `key` to ask again, and changes nothing else. */
  async askAgain(key: string): Promise<void> {
    await this.run((client) => client.incr(epochKey(key)));
  }

  /** Stops every call of `key` for `ms`; a long pause also spends the day. */
  async cooldown(key: string, ms: number): Promise<void> {
    await this.run((client) =>
      client.eval(COOLDOWN_SCRIPT, {
        keys: [`${prefix(key)}:cooldown`],
        arguments: [prefix(key), String(Math.ceil(ms))],
      }),
    );
  }

  /**
   * The provider answered 429: pauses `key` for its `Retry-After`, or backs off when it names
   * none. Never throws: without Redis the caller still waits, only the other jobs do not.
   */
  async throttled(key: string, retryAfterMs: number | undefined): Promise<number> {
    let pause = retryAfterMs ?? BACKOFF_BASE_MS;
    try {
      if (retryAfterMs === undefined) {
        const step = await this.run((client) =>
          client.eval(BACKOFF_SCRIPT, {
            keys: [`${prefix(key)}:backoff`],
            arguments: [String(BACKOFF_TTL_MS)],
          }),
        );
        pause = backoffMs(Number(step));
      }
      await this.cooldown(key, pause);
    } catch {
      this.logger.warn(`AI provider pause of ${key} was not stored`);
    }
    return pause;
  }

  /**
   * A call of `key` ran into its time limit: pauses `key` for 30 s, and twice as long after each
   * further one, up to 4 min, until a call gets through. Never throws, as {@link throttled}.
   */
  async hung(key: string): Promise<void> {
    try {
      const step = await this.run((client) =>
        client.eval(BACKOFF_SCRIPT, {
          keys: [`${prefix(key)}:hung`],
          arguments: [String(HUNG_TTL_MS)],
        }),
      );
      await this.cooldown(key, hungPauseMs(Number(step)));
    } catch {
      this.logger.warn(`AI provider pause of ${key} was not stored`);
    }
  }

  /** A call got through: the next 429 without `Retry-After` and the next pause start small again. */
  async succeeded(key: string): Promise<void> {
    try {
      await this.run((client) =>
        client.eval(CLEAR_SCRIPT, { keys: [`${prefix(key)}:backoff`, `${prefix(key)}:hung`] }),
      );
    } catch {
      // The step expires by itself.
    }
  }

  private async check(
    key: string,
    priority: AiPriority,
    consume: boolean,
    { limits: ownLimits, cost }: ProviderGateOptions,
  ): Promise<ProviderGateDecision> {
    // Lua compares NaN as "within the limit".
    if (cost !== undefined && (!Number.isSafeInteger(cost) || cost < 1))
      throw new RangeError('AI provider gate: the cost must be a positive integer');
    // Read per call: an admin's change applies without a restart.
    const limits = gateLimits(ownLimits ?? this.settings.get('ai.shared_limits'), priority);
    const reply = await this.run((client) =>
      client.eval(GATE_SCRIPT, {
        keys: [`${prefix(key)}:cooldown`],
        arguments: [
          prefix(key),
          consume ? '1' : '0',
          limits.background ? '1' : '0',
          String(limits.rpm),
          String(limits.rpd),
          String(limits.backgroundRpm),
          String(limits.backgroundRpd),
          String(this.windowMs),
          String(cost ?? 1),
        ],
      }),
    );
    // The third number is the reset time of a refusal and the day of an allowed call.
    const [verdict, retryInMs, resetAt, left] = reply as [
      ProviderGateReason | 'ok',
      number,
      number,
      number?,
    ];
    if (verdict === 'ok') {
      return {
        allowed: true,
        ...(cost === undefined ? {} : { day: resetAt }),
        ...(left === undefined ? {} : { room: { left, nextWindowInMs: Math.max(1, retryInMs) } }),
      };
    }
    return {
      allowed: false,
      reason: verdict,
      retryInMs: Math.max(1, retryInMs),
      ...(resetAt > 0 ? { resetAt } : {}),
    };
  }

  /** One command with a deadline; a failed client is dropped, the next call opens a new one. */
  private async run<T>(command: (client: RedisClientType) => Promise<T>): Promise<T> {
    const connection = (this.connection ??= this.connect());
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`no answer in ${String(REDIS_TIMEOUT_MS)} ms`));
      }, REDIS_TIMEOUT_MS);
    });
    try {
      return await Promise.race([
        deadline,
        connection.ready.then(() => command(connection.client)),
      ]);
    } catch (error) {
      if (this.connection === connection) this.connection = undefined;
      destroy(connection.client);
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn(`AI provider gate Redis: ${reason}`);
      throw new ProviderGateUnavailableError({ cause: error });
    } finally {
      clearTimeout(timer);
    }
  }

  private connect(): { client: RedisClientType; ready: Promise<unknown> } {
    const client: RedisClientType = createClient({
      url: this.redisUrl,
      name: 'ai-gate',
      disableOfflineQueue: true,
      socket: { connectTimeout: 1_000, reconnectStrategy: false },
    });
    client.on('error', (error: Error) => {
      this.logger.warn(`AI provider gate Redis connection: ${error.message}`);
    });
    const ready = client.connect();
    // Handled by the command that awaits it; this keeps a dropped one quiet.
    ready.catch(() => undefined);
    return { client, ready };
  }

  onApplicationShutdown(): void {
    if (this.connection) destroy(this.connection.client);
    this.connection = undefined;
  }
}

function prefix(key: string): string {
  return `ai:gate:${key}`;
}

/** A sleeping job compares it with the one it fell asleep under. */
function epochKey(key: string): string {
  return `${prefix(key)}:epoch`;
}

function destroy(client: RedisClientType): void {
  try {
    client.destroy();
  } catch {
    // Already closed.
  }
}
