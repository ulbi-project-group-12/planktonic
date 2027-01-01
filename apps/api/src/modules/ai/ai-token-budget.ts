import { Logger, type OnApplicationShutdown } from '@nestjs/common';
import { createClient, type RedisClientType } from 'redis';
import { type AiKind, isAiTerminalStatus } from '@app/contracts';
import { AI_CONTEXT_MAX_TOKENS, AI_KIND_OUTPUT_TOKENS } from './ai-context-budget.js';
import type { AiRequestsRepository } from './ai-requests.repository.js';

const DAY_MS = 24 * 60 * 60_000;
/** Kept past their day, for a request that ends just after midnight. */
const KEEP_AFTER_DAY_MS = 60 * 60_000;
const REDIS_TIMEOUT_MS = 2_000;
const PREFIX = 'ai:budget';
const REQUESTS_PREFIX = 'ai:requests';

/**
 * What a request of a kind reserves when it is asked for: one full prompt and one full answer. A
 * second model of the chain is not reserved for; what it spends is charged when the request ends.
 */
export function reserveTokensOf(kind: AiKind): number {
  return AI_CONTEXT_MAX_TOKENS + AI_KIND_OUTPUT_TOKENS[kind];
}

/** Tokens per UTC day; null: no ceiling, the tokens are still counted. */
export interface AiBudgetLimits {
  perUserPerDay: number | null;
  perWorkspacePerDay: number | null;
}

/** Requests per UTC day (UL-1074); 0: nobody may ask; null: no ceiling. */
export interface AiRequestLimits {
  perUserPerDay: number;
  perWorkspacePerDay: number | null;
}

export interface AiBudgetReservation {
  /** Who reserves: the id of the request. The same id reserves once. */
  id: string;
  userId: string;
  workspaceId: string;
  tokens: number;
  /** Counted in the day of the workspace's own provider (UL-950), also for the user. */
  own?: boolean;
}

export type AiBudgetDecision =
  | { allowed: true }
  | {
      allowed: false;
      /** Whose day has no room; the user's own when neither has. */
      spent: 'USER' | 'WORKSPACE';
      /** Of what; the number of requests when neither has room: a smaller request does not help. */
      limit: 'REQUESTS' | 'TOKENS';
      retryAfterMs: number;
      /** The next midnight UTC by Redis' clock, epoch ms. */
      resetAt: number;
    };

/** Redis did not answer: nobody knows what is left of the budget. */
export class AiTokenBudgetUnavailableError extends Error {
  constructor(options?: ErrorOptions) {
    super('AI token budget: Redis is unavailable', options);
    this.name = 'AiTokenBudgetUnavailableError';
  }
}

/*
 * Ends the reservation `key`: its tokens become what was `spent`, and with `asked` the request itself is
 * given back too. Of `spent`, the sum of all runs, `before` was charged where the request was counted
 * earlier. A counter that has ended is not made again. An api without UL-1074 counts no request, so its
 * reservations name no such counters.
 */
const GIVE_BACK = `
  local function giveBack(key, spent, asked)
    local held = redis.call('HMGET', key, 'tokens', 'user', 'workspace', 'keep',
      'userRequests', 'workspaceRequests', 'before')
    if not held[1] then return 0 end
    redis.call('DEL', key)
    local reserved = tonumber(held[1])
    local here = math.max(0, spent - tonumber(held[7] or '0'))
    if held[4] then here = math.max(here, reserved) end
    for _, name in ipairs({ held[2], held[3] }) do
      local counted = redis.call('GET', name)
      if counted then
        redis.call('SET', name, math.max(0, tonumber(counted) + here - reserved), 'KEEPTTL')
      end
    end
    if asked and held[5] and held[6] then
      for _, name in ipairs({ held[5], held[6] }) do
        if tonumber(redis.call('GET', name) or '0') > 0 then redis.call('DECR', name) end
      end
    end
    return 1
  end
`;

/*
 * One step for all four counters (tokens and requests, of the user and of the workspace), so that two
 * requests at the edge cannot both pass and a refused one moves none. The day is the UTC
 * day by Redis' clock, as in the provider gate. The reservation names its counters: it is settled in
 * the day it was made in.
 *
 * KEYS[1] reservation. ARGV: prefix, user, workspace, tokens, user limit, workspace limit ('' for
 * none), prefix of the request counters, their user limit, their workspace limit ('' for none), tokens
 * spent so far ('' for a new request). The counter keys are built from Redis' clock (no Redis Cluster
 * here).
 *
 * With the last one the reservation is moved (UL-950): in the same step the old one is given back. One
 * that is where it should be stays, in its own day. One that is gone has expired, so the request is
 * counted anew: the caller knows that it is not over.
 */
const RESERVE_SCRIPT = `
  ${GIVE_BACK}
  local held = redis.call('HGET', KEYS[1], 'user')
  local moves = ARGV[10] ~= ''
  local place = ARGV[1] .. ':u:' .. ARGV[2] .. ':'
  if held and not moves then return { 'ok', 0, 0, '' } end
  if moves and held and string.sub(held, 1, #place) == place then return { 'ok', 0, 0, '' } end
  local time = redis.call('TIME')
  local now = time[1] * 1000 + math.floor(time[2] / 1000)
  local day = math.floor(now / ${String(DAY_MS)})
  local reset = (day + 1) * ${String(DAY_MS)}
  local user = place .. day
  local workspace = ARGV[1] .. ':w:' .. ARGV[3] .. ':' .. day
  local userRequests = ARGV[7] .. ':u:' .. ARGV[2] .. ':' .. day
  local workspaceRequests = ARGV[7] .. ':w:' .. ARGV[3] .. ':' .. day
  local tokens = tonumber(ARGV[4])
  local function full(key, more, limit)
    return limit ~= '' and tonumber(redis.call('GET', key) or '0') + more > tonumber(limit)
  end
  local function refuse(whose, what) return { whose, reset - now, reset, what } end
  if full(userRequests, 1, ARGV[8]) then return refuse('USER', 'REQUESTS') end
  if full(user, tokens, ARGV[5]) then return refuse('USER', 'TOKENS') end
  if full(workspaceRequests, 1, ARGV[9]) then return refuse('WORKSPACE', 'REQUESTS') end
  if full(workspace, tokens, ARGV[6]) then return refuse('WORKSPACE', 'TOKENS') end
  if moves then giveBack(KEYS[1], tonumber(ARGV[10]), true) end
  local ends = reset + ${String(KEEP_AFTER_DAY_MS)}
  for _, key in ipairs({ user, workspace }) do
    redis.call('INCRBY', key, tokens)
    redis.call('PEXPIREAT', key, ends)
  end
  for _, key in ipairs({ userRequests, workspaceRequests }) do
    redis.call('INCR', key)
    redis.call('PEXPIREAT', key, ends)
  end
  redis.call('HSET', KEYS[1], 'tokens', tokens, 'user', user, 'workspace', workspace,
    'userRequests', userRequests, 'workspaceRequests', workspaceRequests,
    'before', moves and ARGV[10] or '0')
  redis.call('PEXPIREAT', KEYS[1], ends)
  return { 'ok', 0, 0, '' }
`;

// KEYS[1] reservation. Only one that is there: a new key would have no end.
const KEEP_SCRIPT = `
  if redis.call('EXISTS', KEYS[1]) == 1 then redis.call('HSET', KEYS[1], 'keep', '1') end
  return 0
`;

// KEYS[1] reservation; ARGV: tokens spent, '1' when there never was a request: only then its place in
// the number of requests is free again.
const SETTLE_SCRIPT = `
  ${GIVE_BACK}
  return giveBack(KEYS[1], tonumber(ARGV[1]), ARGV[2] == '1')
`;

/**
 * The daily token budgets of a user and of a workspace (UL-386), in Redis for all replicas. What a
 * request will spend is not known when it is asked for, so it reserves a fixed amount and gives the
 * rest back when it ends: the second of two requests at the edge sees the first one's reservation.
 *
 * The same reservation counts the request itself against the day's number of requests (UL-1074). That
 * one stays counted however the request ends, a cancel included, unless it was never stored.
 *
 * A reservation that nobody settles (a crash, a lost command) stays charged until its day ends.
 */
export class AiTokenBudget implements OnApplicationShutdown {
  private readonly logger = new Logger(AiTokenBudget.name);
  private connection?: { client: RedisClientType; ready: Promise<unknown> };

  constructor(private readonly redisUrl: string) {}

  /** Throws {@link AiTokenBudgetUnavailableError} without Redis; the reservation may exist then. */
  reserve(
    reservation: AiBudgetReservation,
    limits: AiBudgetLimits,
    requests: AiRequestLimits,
  ): Promise<AiBudgetDecision> {
    return this.place(reservation, limits, requests, '');
  }

  /**
   * Counts a request where `reservation` says (UL-950): in the day of the shared provider or in that of
   * the workspace's own one. When it is counted in the other, it is taken out of there in the same step,
   * with the tokens its runs have `spent` so far left behind. When its reservation has expired, it is
   * counted there as a new one. Refused, it stays where it is. Any number of moves counts it once.
   *
   * Only for a request that is not over (`countInDay`): Redis cannot tell a settled one from an expired
   * one. Throws {@link AiTokenBudgetUnavailableError}: it may have moved then, and may be moved again.
   */
  move(
    reservation: AiBudgetReservation,
    limits: AiBudgetLimits,
    requests: AiRequestLimits,
    spent: number,
  ): Promise<AiBudgetDecision> {
    return this.place(reservation, limits, requests, String(spent));
  }

  private async place(
    { id, userId, workspaceId, tokens, own = false }: AiBudgetReservation,
    { perUserPerDay, perWorkspacePerDay }: AiBudgetLimits,
    requests: AiRequestLimits,
    spent: string,
  ): Promise<AiBudgetDecision> {
    const reply = await this.run((client) =>
      client.eval(RESERVE_SCRIPT, {
        keys: [reservationKey(id)],
        arguments: [
          own ? `${PREFIX}:own` : PREFIX,
          own ? `${workspaceId}:${userId}` : userId,
          workspaceId,
          String(tokens),
          perUserPerDay === null ? '' : String(perUserPerDay),
          perWorkspacePerDay === null ? '' : String(perWorkspacePerDay),
          own ? `${REQUESTS_PREFIX}:own` : REQUESTS_PREFIX,
          String(requests.perUserPerDay),
          requests.perWorkspacePerDay === null ? '' : String(requests.perWorkspacePerDay),
          spent,
        ],
      }),
    );
    const [verdict, retryAfterMs, resetAt, limit] = reply as [
      'ok' | 'USER' | 'WORKSPACE',
      number,
      number,
      'REQUESTS' | 'TOKENS',
    ];
    return verdict === 'ok'
      ? { allowed: true }
      : { allowed: false, spent: verdict, limit, retryAfterMs, resetAt };
  }

  /**
   * The request may have paid for a call that did not say how much: it is charged at least what it
   * reserved, however it ends. Never throws; false when Redis did not confirm it, so the caller has
   * to remember it elsewhere.
   */
  keep(id: string): Promise<boolean> {
    return this.quietly(id, (client) => client.eval(KEEP_SCRIPT, { keys: [reservationKey(id)] }));
  }

  /**
   * Replaces the reservation with what was `spent`. The second call for one id, and a call for one
   * that has expired, change nothing. Never throws: a lost settle costs budget, not an answer.
   */
  async settle(id: string, spent: number): Promise<void> {
    await this.quietly(id, (client) =>
      client.eval(SETTLE_SCRIPT, { keys: [reservationKey(id)], arguments: [String(spent), '0'] }),
    );
  }

  /**
   * Takes back a reservation whose request was never stored: its tokens and its place in the day's
   * number of requests. Only when no row can have its id. Never throws, as {@link settle}.
   */
  async release(id: string): Promise<void> {
    await this.quietly(id, (client) =>
      client.eval(SETTLE_SCRIPT, { keys: [reservationKey(id)], arguments: ['0', '1'] }),
    );
  }

  /**
   * Settles a request that has ended with the tokens of all its runs, which its row holds: call it
   * after the row was moved. One that is not over yet keeps its reservation. Never throws.
   */
  async settleRequest(
    repository: Pick<AiRequestsRepository, 'findSpent'>,
    id: string,
  ): Promise<void> {
    let row;
    try {
      row = await repository.findSpent(id);
    } catch (error) {
      this.warn(id, error);
      return;
    }
    if (row === null || !isAiTerminalStatus(row.status)) return;
    await this.settle(id, row.tokensIn + row.tokensOut);
  }

  onApplicationShutdown(): void {
    if (this.connection) destroy(this.connection.client);
    this.connection = undefined;
  }

  private async quietly(
    id: string,
    command: (client: RedisClientType) => Promise<unknown>,
  ): Promise<boolean> {
    try {
      await this.run(command);
      return true;
    } catch (error) {
      this.warn(id, error);
      return false;
    }
  }

  private warn(id: string, error: unknown): void {
    const cause = error instanceof AiTokenBudgetUnavailableError ? error.cause : error;
    const why = cause instanceof Error ? cause.message : String(cause);
    this.logger.warn(`AI token budget: the reservation ${id} was not corrected (${why})`);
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
      throw new AiTokenBudgetUnavailableError({ cause: error });
    } finally {
      clearTimeout(timer);
    }
  }

  private connect(): { client: RedisClientType; ready: Promise<unknown> } {
    const client: RedisClientType = createClient({
      url: this.redisUrl,
      name: 'ai-budget',
      disableOfflineQueue: true,
      socket: { connectTimeout: 1_000, reconnectStrategy: false },
    });
    client.on('error', (error: Error) => {
      this.logger.warn(`AI token budget Redis connection: ${error.message}`);
    });
    const ready = client.connect();
    // Handled by the command that awaits it; this keeps a dropped one quiet.
    ready.catch(() => undefined);
    return { client, ready };
  }
}

function reservationKey(id: string): string {
  return `${PREFIX}:r:${id}`;
}

function destroy(client: RedisClientType): void {
  try {
    client.destroy();
  } catch {
    // Already closed.
  }
}
