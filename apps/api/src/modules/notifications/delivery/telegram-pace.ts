import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Queue, RateLimiterOptions } from 'bullmq';
import { createClient, type RedisClientType } from 'redis';
import type { Env } from '../../../core/config/env.js';
import { QUEUES } from '../../../core/queue/queue-names.js';

/**
 * BullMQ's limiter of the queue, counted in Redis for all workers together: a job every 40 ms, so 25 a
 * second, evenly. Telegram allows a bot about 30 messages a second. `Queue.rateLimit` works only on a
 * queue whose workers have a limiter.
 */
export const TELEGRAM_LIMITER: RateLimiterOptions = { max: 1, duration: 40 };

/** Telegram allows about one message a second in one chat. */
export const CHAT_STEP_MS = 1_100;

const REDIS_TIMEOUT_MS = 2_000;
const PAUSE_KEY = 'telegram:pace:pause';
const chatKey = (chatId: bigint) => `telegram:pace:chat:${String(chatId)}`;

export type TelegramTurn =
  /** The call may be made, now. */
  | { kind: 'free' }
  /** Telegram asked the whole bot to wait, and no job of the queue starts until that is over. */
  | { kind: 'paused' }
  /** The next message may go to this chat in `ms`. */
  | { kind: 'busy'; ms: number };

// KEYS: pause, chat. ARGV: step ms. A turn is taken only when nothing speaks against it.
const TAKE_SCRIPT = `
  local pause = redis.call('PTTL', KEYS[1])
  if pause > 0 then return { 'paused', pause } end
  if redis.call('SET', KEYS[2], '1', 'NX', 'PX', ARGV[1]) then return { 'free', 0 } end
  return { 'busy', math.max(1, redis.call('PTTL', KEYS[2])) }
`;

// KEYS: pause. ARGV: ms. A shorter pause never cuts a longer one; answers what is left.
const PAUSE_SCRIPT = `
  if redis.call('PTTL', KEYS[1]) < tonumber(ARGV[1]) then
    redis.call('SET', KEYS[1], '1', 'PX', ARGV[1])
  end
  return redis.call('PTTL', KEYS[1])
`;

/**
 * The pace of the bot (UL-357), in Redis and so one for all workers. It never waits itself: it says that
 * a call may not be made now, and the job goes back to the queue instead of holding a place in a worker.
 *
 * The pause is kept twice. BullMQ's limit on the queue keeps jobs from being started. The key here stops
 * those that had started before, and tells how long the pause really is, as a later, shorter
 * `Queue.rateLimit` would replace a longer one.
 *
 * Fails closed: without Redis there is no turn, and the job is tried again.
 */
@Injectable()
export class TelegramPace implements OnApplicationShutdown {
  private readonly logger = new Logger(TelegramPace.name);
  private connection?: { client: RedisClientType; ready: Promise<unknown> };

  constructor(
    private readonly config: ConfigService<Env, true>,
    @InjectQueue(QUEUES.telegramSend) private readonly sends: Queue,
  ) {}

  /** Asks for one call to this chat. Right before the claim, as a turn is spent when it is given. */
  async take(chatId: bigint): Promise<TelegramTurn> {
    const reply = await this.run((client) =>
      client.eval(TAKE_SCRIPT, {
        keys: [PAUSE_KEY, chatKey(chatId)],
        arguments: [String(CHAT_STEP_MS)],
      }),
    );
    const [kind, ms] = reply as [TelegramTurn['kind'], number];
    if (kind !== 'paused') return { kind, ms };
    // Otherwise the job would be taken again at once, and again.
    await this.sends.rateLimit(ms);
    return { kind };
  }

  /**
   * The call begins: the step to the next one counts from here, however long the claim took. Nobody
   * waits for it, so Redis can neither hold up a claimed row nor fail it; the turn of `take` stays then.
   */
  began(chatId: bigint): void {
    this.run((client) => client.set(chatKey(chatId), '1', { PX: CHAT_STEP_MS })).catch(
      (error: unknown) => {
        this.logger.warn(`Telegram pace: the step counts from the turn: ${String(error)}`);
      },
    );
  }

  /** Telegram answered 429: no worker calls it for `ms`. */
  async pause(ms: number): Promise<void> {
    const left = await this.run((client) =>
      client.eval(PAUSE_SCRIPT, { keys: [PAUSE_KEY], arguments: [String(Math.ceil(ms))] }),
    );
    await this.sends.rateLimit(Math.max(1, Number(left)));
  }

  onApplicationShutdown(): void {
    if (this.connection) destroy(this.connection.client);
    this.connection = undefined;
  }

  /** One command with a deadline; a failed client is dropped, the next call opens a new one. */
  private async run<T>(command: (client: RedisClientType) => Promise<T>): Promise<T> {
    const connection = (this.connection ??= this.connect());
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Telegram pace: no answer of Redis in ${String(REDIS_TIMEOUT_MS)} ms`));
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
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private connect(): { client: RedisClientType; ready: Promise<unknown> } {
    const client: RedisClientType = createClient({
      url: this.config.get('REDIS_URL', { infer: true }),
      name: 'telegram-pace',
      disableOfflineQueue: true,
      socket: { connectTimeout: 1_000, reconnectStrategy: false },
    });
    client.on('error', (error: Error) => {
      this.logger.warn(`Telegram pace Redis connection: ${error.message}`);
    });
    const ready = client.connect();
    // Handled by the command that awaits it; this keeps a dropped one quiet.
    ready.catch(() => undefined);
    return { client, ready };
  }
}

function destroy(client: RedisClientType): void {
  try {
    client.destroy();
  } catch {
    // Already closed.
  }
}
