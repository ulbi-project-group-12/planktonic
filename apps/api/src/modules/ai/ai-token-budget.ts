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

export interface AiBudgetReservation {
  /** Who reserves: the id of the request. The same id reserves once. */
  id: string;
  userId: string;
  workspaceId: string;
  tokens: number;
}

export type AiBudgetDecision =
  | { allowed: true }
  | {
      allowed: false;
      /** Whose budget has no room; the user's own when neither has. */
      spent: 'USER' | 'WORKSPACE';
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
 * One step for both counters, so that two requests at the edge cannot both pass and a refused one
 * moves neither. The day is the UTC day by Redis' clock, as in the provider gate. The reservation
 * names its counters: it is settled in the day it was made in.
 *
 * KEYS[1] reservation. ARGV: prefix, user, workspace, tokens, user limit, workspace limit ('' for
 * none). The counter keys are built from Redis' clock (no Redis Cluster here).
 */
const RESERVE_SCRIPT = `
  if redis.call('EXISTS', KEYS[1]) == 1 then return { 'ok', 0, 0 } end
  local time = redis.call('TIME')
  local now = time[1] * 1000 + math.floor(time[2] / 1000)
  local day = math.floor(now / ${String(DAY_MS)})
  local reset = (day + 1) * ${String(DAY_MS)}
  local user = ARGV[1] .. ':u:' .. ARGV[2] .. ':' .. day
  local workspace = ARGV[1] .. ':w:' .. ARGV[3] .. ':' .. day
  local tokens = tonumber(ARGV[4])
  local function full(key, limit)
    return limit ~= '' and tonumber(redis.call('GET', key) or '0') + tokens > tonumber(limit)
  end
  if full(user, ARGV[5]) then return { 'USER', reset - now, reset } end
  if full(workspace, ARGV[6]) then return { 'WORKSPACE', reset - now, reset } end
  local ends = reset + ${String(KEEP_AFTER_DAY_MS)}
  for _, key in ipairs({ user, workspace }) do
    redis.call('INCRBY', key, tokens)
    redis.call('PEXPIREAT', key, ends)
  end
  redis.call('HSET', KEYS[1], 'tokens', tokens, 'user', user, 'workspace', workspace)
  redis.call('PEXPIREAT', KEYS[1], ends)
  return { 'ok', 0, 0 }
`;

// KEYS[1] reservation. Only one that is there: a new key would have no end.
const KEEP_SCRIPT = `
  if redis.call('EXISTS', KEYS[1]) == 1 then redis.call('HSET', KEYS[1], 'keep', '1') end
  return 0
`;

// KEYS[1] reservation; ARGV: tokens spent. A counter that has ended is not made again.
const SETTLE_SCRIPT = `
  local held = redis.call('HMGET', KEYS[1], 'tokens', 'user', 'workspace', 'keep')
  if not held[1] then return 0 end
  redis.call('DEL', KEYS[1])
  local reserved = tonumber(held[1])
  local spent = tonumber(ARGV[1])
  if held[4] then spent = math.max(spent, reserved) end
  for _, key in ipairs({ held[2], held[3] }) do
    local counted = redis.call('GET', key)
    if counted then
      redis.call('SET', key, math.max(0, tonumber(counted) + spent - reserved), 'KEEPTTL')
    end
  end
  return 1
`;

/**
 * The daily token budgets of a user and of a workspace (UL-386), in Redis for all replicas. What a
 * request will spend is not known when it is asked for, so it reserves a fixed amount and gives the
 * rest back when it ends: the second of two requests at the edge sees the first one's reservation.
 *
 * A reservation that nobody settles (a crash, a lost command) stays charged until its day ends.
 */
export class AiTokenBudget implements OnApplicationShutdown {
  private readonly logger = new Logger(AiTokenBudget.name);
  private connection?: { client: RedisClientType; ready: Promise<unknown> };

  constructor(private readonly redisUrl: string) {}

  /** Throws {@link AiTokenBudgetUnavailableError} without Redis; the reservation may exist then. */
  async reserve(
    { id, userId, workspaceId, tokens }: AiBudgetReservation,
    { perUserPerDay, perWorkspacePerDay }: AiBudgetLimits,
  ): Promise<AiBudgetDecision> {
    const reply = await this.run((client) =>
      client.eval(RESERVE_SCRIPT, {
        keys: [reservationKey(id)],
        arguments: [
          PREFIX,
          userId,
          workspaceId,
          String(tokens),
          perUserPerDay === null ? '' : String(perUserPerDay),
          perWorkspacePerDay === null ? '' : String(perWorkspacePerDay),
        ],
      }),
    );
    const [verdict, retryAfterMs, resetAt] = reply as ['ok' | 'USER' | 'WORKSPACE', number, number];
    return verdict === 'ok'
      ? { allowed: true }
      : { allowed: false, spent: verdict, retryAfterMs, resetAt };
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
      client.eval(SETTLE_SCRIPT, { keys: [reservationKey(id)], arguments: [String(spent)] }),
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
