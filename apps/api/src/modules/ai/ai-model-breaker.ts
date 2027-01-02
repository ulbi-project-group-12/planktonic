import { randomUUID } from 'node:crypto';
import { Logger, type OnApplicationShutdown } from '@nestjs/common';
import { createClient, type RedisClientType } from 'redis';
import type { SettingsService } from '../../core/settings/settings.service.js';
import type { ChainModel } from './ai-model-chain.repository.js';
import { AI_CHAT_TIMEOUT_MS } from './ai-provider.js';
import { AI_CATALOG_SYNC_EVERY_MS } from './catalog/ai-catalog-sync.processor.js';

const MINUTE_MS = 60_000;

// Engineering defaults: the provider documents no recovery time.
/** Failures count together when they fall into one window of this length. */
export const BREAKER_WINDOW_MS = 5 * MINUTE_MS;
/** The longest a breaker stays open after the model or its route was down. */
export const BREAKER_MAX_OPEN_MS = 15 * MINUTE_MS;
/** The same after a 429 of the model's upstream. */
export const BREAKER_MAX_UPSTREAM_OPEN_MS = 30 * MINUTE_MS;

/** How long a model without calls stays half-open before it counts as closed again. */
const STEP_TTL_MS = 24 * 60 * MINUTE_MS;
/** Longer than any call: a probe frees itself only when its job died. */
const CALL_TTL_MS = AI_CHAT_TIMEOUT_MS + 20_000;
const REDIS_TIMEOUT_MS = 2_000;

/** `unknown`: Redis did not answer; the model is used as if its breaker were closed. */
export type BreakerState = 'closed' | 'open' | 'unknown';

/** What an admin is told about a breaker (UL-951). */
export interface BreakerReading {
  state: BreakerState | 'half_open';
  /** Why it is open. */
  cause: 'manual' | 'failures' | 'upstream' | 'unknown_model' | null;
  /** How much longer it stays open. */
  leftMs: number | null;
}

/** `changed`: an admin has opened or closed it since; nothing was done. */
export type BreakerSetOutcome = 'done' | 'changed' | 'unknown';

/** What a job may do with a model now, and what it hands back with the outcome. */
export interface BreakerPass {
  /**
   * `probe`: half-open, and this job is the one that may try. `gone`: open, because the provider
   * did not know the model. `busy`: half-open, and another job is trying it now. `forced`: an
   * admin opened it, and it is not tried whatever the others do.
   */
  state: BreakerState | 'probe' | 'gone' | 'busy' | 'forced';
  /** Of a `probe` only. */
  token?: string;
  /**
   * When the call began, by Redis' clock. Its outcome says nothing about a breaker that opened
   * later: that one ends by its own time and probe.
   */
  at?: number;
}

export interface BreakerFailure {
  /** The model's upstream answered 429: opens at once. Otherwise the failure is counted. */
  upstream: boolean;
  retryAfterMs?: number;
  /** The provider does not know the model: open until the catalog sync has had its turn. */
  gone?: boolean;
}

/**
 * How long the 1st, 2nd, 3rd… opening in a row lasts: twice as long each time, up to `capMs`; the
 * last entry holds for all later ones.
 */
export function openTimes(baseMs: number, capMs: number): number[] {
  const times: number[] = [];
  let next = Math.max(1, Math.ceil(baseMs));
  for (; next < capMs; next *= 2) times.push(next);
  return [...times, capMs];
}

/*
 * Six keys per model, `ai:breaker:<provider>:<model id>:*`:
 *
 * - `forced`    exists while an admin holds the breaker open; its TTL is the time left. No outcome of
 *               a call touches it, and the other keys go on as if it were not there.
 * - `open`      exists while the breaker is open; its TTL is the time left. `gone`
 *               when the provider does not know the model, `upstream` after a 429 of its upstream,
 *               else `1`.
 * - `step`      openings since the last success. With no `open` next to it: half-open.
 * - `opened`    when the breaker opened last, or an admin closed it (ms). A success keeps it: it is
 *               there for the calls that began before that, and expires once they must all have ended.
 * - `failures`  counted failures of the current window, while closed.
 * - `probe`     the token of the one job that tries a half-open model.
 *
 * Each script is one atomic step, so two workers cannot interleave inside it.
 */

const NOW = `
  local time = redis.call('TIME')
  local now = time[1] * 1000 + math.floor(time[2] / 1000)
`;
// KEYS: open, step, probe, forced. ARGV: token, probe TTL. Returns the state and the time.
const ENTER_SCRIPT = `${NOW}
  if redis.call('EXISTS', KEYS[4]) == 1 then return {'forced', now} end
  local open = redis.call('GET', KEYS[1])
  if open then return {open == 'gone' and 'gone' or 'open', now} end
  if redis.call('EXISTS', KEYS[2]) == 0 then return {'closed', now} end
  if redis.call('SET', KEYS[3], ARGV[1], 'NX', 'PX', ARGV[2]) then return {'probe', now} end
  return {'busy', now}
`;

// KEYS: open, step, probe, failures, opened. ARGV: token, when the call began, why ('' for a counted
// failure, else the value of `open`), threshold, window, step TTL, `opened` TTL, then the open times.
// Returns 1 when the breaker is open afterwards.
const FAILED_SCRIPT = `${NOW}
  local probe = redis.call('GET', KEYS[3]) == ARGV[1]
  if probe then redis.call('DEL', KEYS[3]) end
  -- Opened while this call ran: one outage does not double its own time.
  if redis.call('EXISTS', KEYS[1]) == 1 then return 1 end
  -- The same when that opening is already over.
  if tonumber(redis.call('GET', KEYS[5]) or 0) >= tonumber(ARGV[2]) then return 0 end
  local reopen = probe and redis.call('EXISTS', KEYS[2]) == 1
  if ARGV[3] == '' and not reopen then
    local count = redis.call('INCR', KEYS[4])
    if count == 1 then redis.call('PEXPIRE', KEYS[4], ARGV[5]) end
    if count < tonumber(ARGV[4]) then return 0 end
  end
  local step = redis.call('INCR', KEYS[2])
  redis.call('PEXPIRE', KEYS[2], ARGV[6])
  redis.call('SET', KEYS[5], string.format('%.0f', now), 'PX', ARGV[7])
  redis.call('DEL', KEYS[4])
  redis.call('SET', KEYS[1], ARGV[3] == '' and '1' or ARGV[3], 'PX', ARGV[7 + math.min(step, #ARGV - 7)])
  return 1
`;

// KEYS: open, step, probe, failures, opened. ARGV: token, when the call began. Returns 1 when the
// breaker opened since then, and so stays as it is.
const SUCCEEDED_SCRIPT = `
  if redis.call('GET', KEYS[3]) == ARGV[1] then redis.call('DEL', KEYS[3]) end
  if tonumber(redis.call('GET', KEYS[5]) or 0) >= tonumber(ARGV[2]) then return 1 end
  redis.call('DEL', KEYS[1], KEYS[2], KEYS[4])
  return 0
`;

// KEYS: probe. ARGV: token.
const RELEASE_SCRIPT = `
  if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('DEL', KEYS[1]) end
  return 0
`;

// KEYS: open, step and forced of each model in turn. The ms until the first of them may be tried: 0
// when one is closed, -1 when none is open or closed (its time ended just now).
const NEXT_FREE_SCRIPT = `
  local least = -1
  for i = 1, #KEYS, 3 do
    local left = math.max(redis.call('PTTL', KEYS[i]), redis.call('PTTL', KEYS[i + 2]))
    if left < 0 and redis.call('EXISTS', KEYS[i + 1]) == 0 then return 0 end
    if left >= 0 and (least < 0 or left < least) then least = left end
  end
  return least
`;

// KEYS: open and forced of each model in turn. The ms until the first of them may be tried, when a
// request that runs now would wait for that: each is open, and the one tried all the same (the first
// that is neither gone nor forced) was refused by its upstream, or there is none and an admin holds
// one. 0 when a request would be answered or fail at once.
const REST_SCRIPT = `
  local least = -1
  local tried
  local held = false
  for i = 1, #KEYS, 2 do
    local open = redis.call('GET', KEYS[i])
    local forced = redis.call('PTTL', KEYS[i + 1])
    if forced >= 0 then
      held = true
    else
      if not open then return 0 end
      if open ~= 'gone' then tried = tried or open end
    end
    local left = math.max(redis.call('PTTL', KEYS[i]), forced)
    if least < 0 or left < least then least = left end
  end
  if tried == 'upstream' or (not tried and held) then return math.max(least, 0) end
  return 0
`;

// KEYS: open, step and forced of each model in turn. Returns state, cause and ms left of each.
const READ_SCRIPT = `
  local all = {}
  for i = 1, #KEYS, 3 do
    local open = redis.call('GET', KEYS[i])
    local left = redis.call('PTTL', KEYS[i])
    local forced = redis.call('PTTL', KEYS[i + 2])
    if forced >= 0 then
      table.insert(all, {'open', 'manual', math.max(left, forced)})
    elseif open then
      local cause = open == 'gone' and 'unknown_model' or open == 'upstream' and open or 'failures'
      table.insert(all, {'open', cause, math.max(left, 0)})
    elseif redis.call('EXISTS', KEYS[i + 1]) == 1 then
      table.insert(all, {'half_open', '', 0})
    else
      table.insert(all, {'closed', '', 0})
    end
  end
  return all
`;

// KEYS: forced, open, step, probe, failures, opened. ARGV: '1' to open and '0' to close, whether the
// admin saw it as forced, the open time, `opened` TTL. Returns 0 when what they saw has changed.
// Closing sets `opened`: a call that began before says nothing about the breaker closed since.
const SET_SCRIPT = `${NOW}
  if redis.call('EXISTS', KEYS[1]) ~= tonumber(ARGV[2]) then return 0 end
  if ARGV[1] == '1' then
    redis.call('SET', KEYS[1], '1', 'PX', ARGV[3])
    return 1
  end
  redis.call('DEL', KEYS[1], KEYS[2], KEYS[3], KEYS[4], KEYS[5])
  redis.call('SET', KEYS[6], string.format('%.0f', now), 'PX', ARGV[4])
  return 1
`;

/**
 * The circuit breaker of every chain model (UL-548), shared by all workers through Redis. A model
 * that keeps failing is left alone for a while, then one job tries it (half-open): its success
 * closes the breaker, its failure opens it for twice as long.
 *
 * Never throws: without Redis every model counts as usable and nothing is recorded. A request must
 * not fail because of this bookkeeping.
 */
export class AiModelBreaker implements OnApplicationShutdown {
  private readonly logger = new Logger(AiModelBreaker.name);
  private connection?: { client: RedisClientType; ready: Promise<unknown> };

  constructor(
    private readonly redisUrl: string,
    private readonly settings: Pick<SettingsService, 'get'>,
  ) {}

  /** Asks to use the model. A `probe` must be handed back through one of the methods below. */
  async enter(model: ChainModel): Promise<BreakerPass> {
    const key = keysOf(model);
    const token = randomUUID();
    const reply = await this.run((client) =>
      client.eval(ENTER_SCRIPT, {
        keys: [key.open, key.step, key.probe, key.forced],
        arguments: [token, String(CALL_TTL_MS)],
      }),
    );
    if (reply === undefined) return { state: 'unknown' };
    const [state, at] = reply as unknown as [Exclude<BreakerPass['state'], 'unknown'>, number];
    return state === 'probe' ? { state, at, token } : { state, at };
  }

  /** The model did not answer; the state afterwards. */
  async failed(
    model: ChainModel,
    pass: BreakerPass,
    { upstream, retryAfterMs, gone = false }: BreakerFailure,
  ): Promise<BreakerState> {
    if (pass.state === 'unknown') return 'unknown';
    // Read per call: an admin's change applies without a restart.
    const { failureThreshold, cooldownSeconds } = this.settings.get('ai.breaker');
    const cooldownMs = cooldownSeconds * 1000;
    // An admin's longer cooldown wins over our cap.
    const cap = Math.max(cooldownMs, upstream ? BREAKER_MAX_UPSTREAM_OPEN_MS : BREAKER_MAX_OPEN_MS);
    const times = gone
      ? [AI_CATALOG_SYNC_EVERY_MS]
      : openTimes((upstream ? retryAfterMs : undefined) ?? cooldownMs, cap);
    const key = keysOf(model);
    const open = await this.run((client) =>
      client.eval(FAILED_SCRIPT, {
        keys: [key.open, key.step, key.probe, key.failures, key.opened],
        arguments: [
          pass.token ?? '',
          String(pass.at ?? 0),
          gone ? 'gone' : upstream ? 'upstream' : '',
          String(failureThreshold),
          String(BREAKER_WINDOW_MS),
          String(STEP_TTL_MS),
          String(CALL_TTL_MS),
          ...times.map(String),
        ],
      }),
    );
    if (open === undefined) return 'unknown';
    return open === 1 ? 'open' : 'closed';
  }

  /**
   * The model answered: closes its breaker and forgets its failures, unless the breaker opened
   * after the call began.
   */
  async succeeded(model: ChainModel, pass: BreakerPass): Promise<BreakerState> {
    if (pass.state === 'unknown') return 'unknown';
    const key = keysOf(model);
    const reply = await this.run((client) =>
      client.eval(SUCCEEDED_SCRIPT, {
        keys: [key.open, key.step, key.probe, key.failures, key.opened],
        arguments: [pass.token ?? '', String(pass.at ?? 0)],
      }),
    );
    if (reply === undefined) return 'unknown';
    return reply === 1 ? 'open' : 'closed';
  }

  /** The call says nothing about the model: a probe goes back for the next job to take. */
  async release(model: ChainModel, pass: BreakerPass): Promise<void> {
    const { token } = pass;
    if (token === undefined) return;
    await this.run((client) =>
      client.eval(RELEASE_SCRIPT, { keys: [keysOf(model).probe], arguments: [token] }),
    );
  }

  /** How long until one of the models may be tried again; undefined without Redis. */
  async nextFreeIn(models: readonly ChainModel[]): Promise<number | undefined> {
    const keys = models.map(keysOf).flatMap(({ open, step, forced }) => [open, step, forced]);
    const left = await this.run((client) => client.eval(NEXT_FREE_SCRIPT, { keys }));
    return left === undefined ? undefined : Math.max(0, Number(left));
  }

  /** How long the models rest together; 0 when they do not, undefined without Redis. */
  async restOf(models: readonly ChainModel[]): Promise<number | undefined> {
    const keys = models.map(keysOf).flatMap(({ open, forced }) => [open, forced]);
    const left = await this.run((client) => client.eval(REST_SCRIPT, { keys }));
    return left === undefined ? undefined : Math.max(0, Number(left));
  }

  /** The state of each model, in one round; `unknown` for all without Redis. */
  async read(models: readonly ChainModel[]): Promise<BreakerReading[]> {
    const keys = models.map(keysOf).flatMap(({ open, step, forced }) => [open, step, forced]);
    const reply =
      models.length === 0 ? [] : await this.run((client) => client.eval(READ_SCRIPT, { keys }));
    if (reply === undefined) {
      return models.map(() => ({ state: 'unknown', cause: null, leftMs: null }));
    }
    const rows = reply as unknown as ['closed' | 'open' | 'half_open', string, number][];
    return rows.map(([state, cause, left]) =>
      state === 'open'
        ? { state, cause: cause as BreakerReading['cause'], leftMs: left }
        : { state, cause: null, leftMs: null },
    );
  }

  /**
   * An admin opens the breaker for {@link BREAKER_MAX_OPEN_MS}, or closes it: what an admin and what
   * the failures did is gone. `expectedManual`: whether they saw it as opened by an admin. `unknown`
   * when Redis did not confirm; it may have done it all the same.
   */
  async set(
    model: ChainModel,
    state: 'open' | 'closed',
    expectedManual: boolean,
  ): Promise<BreakerSetOutcome> {
    const key = keysOf(model);
    const reply = await this.run((client) =>
      client.eval(SET_SCRIPT, {
        keys: [key.forced, key.open, key.step, key.probe, key.failures, key.opened],
        arguments: [
          state === 'open' ? '1' : '0',
          expectedManual ? '1' : '0',
          String(BREAKER_MAX_OPEN_MS),
          String(CALL_TTL_MS),
        ],
      }),
    );
    if (reply === undefined) return 'unknown';
    return reply === 1 ? 'done' : 'changed';
  }

  /** One command with a deadline; undefined when it failed. The next call opens a new client. */
  private async run<T>(command: (client: RedisClientType) => Promise<T>): Promise<T | undefined> {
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
      this.logger.warn(`AI model breaker Redis: ${reason}`);
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  private connect(): { client: RedisClientType; ready: Promise<unknown> } {
    const client: RedisClientType = createClient({
      url: this.redisUrl,
      name: 'ai-breaker',
      disableOfflineQueue: true,
      socket: { connectTimeout: 1_000, reconnectStrategy: false },
    });
    // The command that meets the broken connection logs it, once.
    client.on('error', () => undefined);
    const ready = client.connect();
    ready.catch(() => undefined);
    return { client, ready };
  }

  onApplicationShutdown(): void {
    if (this.connection) destroy(this.connection.client);
    this.connection = undefined;
  }
}

function keysOf({ provider, modelId }: ChainModel) {
  const prefix = `ai:breaker:${provider}:${modelId}`;
  return {
    forced: `${prefix}:forced`,
    open: `${prefix}:open`,
    step: `${prefix}:step`,
    probe: `${prefix}:probe`,
    failures: `${prefix}:failures`,
    opened: `${prefix}:opened`,
  };
}

function destroy(client: RedisClientType): void {
  try {
    client.destroy();
  } catch {
    // Already closed.
  }
}
