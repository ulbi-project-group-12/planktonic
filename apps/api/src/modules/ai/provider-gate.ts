import { Logger, type OnApplicationShutdown } from '@nestjs/common';
import { createClient, type RedisClientType } from 'redis';
import type { SettingsService } from '../../core/settings/settings.service.js';
import { AI_PRIORITY, type AiPriority } from './ai-priority.js';

/** The key of the shared free chat model. Embeddings and own keys add theirs (UL-387, UL-537). */
export const AI_CHAT_GATE_KEY = 'chat:shared';

/** The part of the daily limit background jobs may use; the rest stays for people. */
export const AI_BACKGROUND_DAY_SHARE = 0.8;

/** A provider pause longer than this means its daily quota is spent. */
export const AI_DAY_PAUSE_MS = 5 * 60_000;

const BACKOFF_BASE_MS = 1_000;
const BACKOFF_CAP_MS = 60_000;
const BACKOFF_TTL_MS = 5 * 60_000;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const REDIS_TIMEOUT_MS = 2_000;

export type ProviderGateReason = 'minute' | 'day' | 'cooldown';

export type ProviderGateDecision = { allowed: true } | ({ allowed: false } & ProviderGateRefusal);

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

  constructor({ retryInMs, reason }: ProviderGateRefusal) {
    super(`AI provider gate: busy (${reason})`);
    this.name = 'ProviderGateBusyError';
    this.retryInMs = retryInMs;
    this.reason = reason;
  }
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
  rpd: number;
  backgroundShare: number;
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
 * minute window ms. The window keys are built from Redis' clock (no Redis Cluster here).
 */
const GATE_SCRIPT = `
  local prefix = ARGV[1]
  local consume = ARGV[2] == '1'
  local background = ARGV[3] == '1'
  local window = tonumber(ARGV[8])
  local time = redis.call('TIME')
  local now = time[1] * 1000 + math.floor(time[2] / 1000)
  local day = math.floor(now / ${String(DAY_MS)})
  local reset = (day + 1) * ${String(DAY_MS)}
  local slot = math.floor(now / window)
  local dayKey = prefix .. ':d:' .. day
  local minuteKey = prefix .. ':m:' .. slot
  local function count(key) return tonumber(redis.call('GET', key) or '0') end

  local cooldown = redis.call('PTTL', KEYS[1])
  if redis.call('EXISTS', prefix .. ':out:' .. day) == 1 or count(dayKey) >= tonumber(ARGV[5])
    or (background and count(dayKey .. ':bg') >= tonumber(ARGV[7])) then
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
    local function add(key, ttl)
      if redis.call('INCR', key) == 1 then redis.call('PEXPIRE', key, ttl) end
    end
    add(minuteKey, window * 2)
    add(dayKey, ${String(DAY_MS * 2)})
    if background then
      add(minuteKey .. ':bg', window * 2)
      add(dayKey .. ':bg', ${String(DAY_MS * 2)})
    end
  end
  return { 'ok', 0, 0 }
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

const CLEAR_SCRIPT = `return redis.call('DEL', KEYS[1])`;

/**
 * The provider's limits (UL-539), shared by every process through Redis: requests per minute and
 * per day, the background share of both, and a pause after a 429. `AiProvider` takes a slot for
 * every call; the processor only looks (`peek`) before it starts a job.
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
  acquire(key: string, priority: AiPriority): Promise<ProviderGateDecision> {
    return this.check(key, priority, true);
  }

  /** The same answer without taking anything. */
  peek(key: string, priority: AiPriority): Promise<ProviderGateDecision> {
    return this.check(key, priority, false);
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

  /** A call got through: the next 429 without `Retry-After` starts from 1 s again. */
  async succeeded(key: string): Promise<void> {
    try {
      await this.run((client) => client.eval(CLEAR_SCRIPT, { keys: [`${prefix(key)}:backoff`] }));
    } catch {
      // The step expires by itself.
    }
  }

  private async check(
    key: string,
    priority: AiPriority,
    consume: boolean,
  ): Promise<ProviderGateDecision> {
    // Read per call: an admin's change applies without a restart.
    const limits = gateLimits(this.settings.get('ai.shared_limits'), priority);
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
        ],
      }),
    );
    const [verdict, retryInMs, resetAt] = reply as [ProviderGateReason | 'ok', number, number];
    if (verdict === 'ok') return { allowed: true };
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

function destroy(client: RedisClientType): void {
  try {
    client.destroy();
  } catch {
    // Already closed.
  }
}
