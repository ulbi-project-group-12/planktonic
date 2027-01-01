// Quiet time against everything that can happen at once (UL-358): the real processors on a small model
// of the table, the queue and Telegram. Every step of every actor (a query, a queue command, the call)
// is taken in a random order, between them settings change, the clock moves, workers die and Redis
// loses its jobs. Whatever the order:
//   - nothing is sent in quiet time;
//   - one notification gives at most one message, and a call that may have delivered is never repeated;
//   - nothing is lost: a message ends SENT unless a reason of UL-356 says otherwise;
//   - without a death nothing sleeps longer than the settings of now ask.
// And of the pace and the answers of Telegram (UL-357):
//   - no call while the bot is paused, two calls to one chat are a step apart, none is made a day late;
//   - a 429 spends no try, a chat that is closed to the bot is not asked again, a newer link stays.
// The SQL itself is checked in test/integration/telegram-quiet-time.int-spec.ts.
import { Logger } from '@nestjs/common';
import { DelayedError, type Job, type Queue, RateLimitError } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TelegramLinkService } from '../../telegram/telegram-link.service.js';
import {
  MAX_PAUSE_MS,
  type TelegramSendOutcome,
  type TelegramSender,
} from '../../telegram/telegram-sender.js';
import type { DeliveryPlan } from '../quiet-time.js';
import { DeliveryScheduleService } from './delivery-schedule.service.js';
import {
  DELIVERY_MAX_AGE_MS,
  HELD_SPACING_MS,
  LONGEST_BACKOFF_MS,
  planSend,
  type QuietSettings,
  sameSettings,
  type TelegramSendJob,
  telegramJobId,
} from './delivery.js';
import {
  DELIVERY_SWEEP_GRACE_MS,
  NotificationDeliveryProcessor,
} from './notification-delivery.processor.js';
import type { NotificationDeliveryRepository } from './notification-delivery.repository.js';
import type { TelegramMessageService } from './telegram-message.service.js';
import { CHAT_STEP_MS, type TelegramPace, type TelegramTurn } from './telegram-pace.js';
import { TelegramSendProcessor, type TelegramSendResult } from './telegram-send.processor.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.parse('2026-12-10T10:00:00.000Z'); // a Thursday
const USER = '0193b3a0-7c1e-7000-8000-0000000000b2';
const idOf = (n: number) => `0193b3a0-7c1e-7000-8000-${String(n).padStart(12, '0')}`;

/** mulberry32: the same seed gives the same story. */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

type State = 'PENDING' | 'SENDING' | 'SENT' | 'SKIPPED' | 'FAILED';
interface Row {
  id: string;
  state: State;
  reason: string | null;
  sendAfter: number;
  updatedAt: number;
  read: boolean;
}
interface ModelJob {
  state: 'waiting' | 'active' | 'delayed';
  runAt: number;
  /** As BullMQ keeps it: how long the job was put to sleep for, not until when. */
  delay: number;
  attemptsMade: number;
  /** When its last run began. */
  processedOn?: number;
}
/** One running processor. `dead`: its worker is gone and none of its steps happens any more. */
interface Actor {
  name: string;
  jobId?: string;
  dead: boolean;
  done: boolean;
}
interface Step {
  actor: Actor;
  take: () => void;
}

class World {
  readonly random: () => number;
  readonly rows = new Map<string, Row>();
  readonly jobs = new Map<string, ModelJob>();
  readonly created: { id: string; at: number }[] = [];
  /** What the outbox holds: `changed`, or the id of a new notification. */
  readonly events: string[] = [];
  readonly actors: Actor[] = [];
  readonly calls = new Map<string, TelegramSendOutcome['kind'][]>();
  /** When each call was made. */
  readonly callTimes: number[] = [];
  readonly problems: string[] = [];
  readonly story: string[] = [];
  private made = 0;
  steps: Step[] = [];
  settings: QuietSettings = { dndUntil: null, tz: 'UTC', workHours: null };
  deaths = 0;
  /** Reads of the settings that failed after a job was put to sleep. */
  blips = 0;
  blipChance = 0.3;
  /** What Telegram answers in the last part of a story: it takes everything. */
  calm = false;
  /** The person's chat, and whether they blocked the bot. */
  linkedAt: number | null = START - HOUR;
  blocked = false;
  blocks = 0;
  /** Until when Telegram refuses everything, and what Redis knows of it. */
  floodUntil = 0;
  pausedUntil = 0;
  queueLimitedUntil = 0;
  chatFreeAt = 0;
  lastClaim = -Infinity;
  /** The order of turns, pauses and losses of Redis: several happen within one millisecond. */
  private order = 0;
  /** When each run last asked for a turn. */
  private readonly askedAt = new Map<Actor, number>();
  private lastClaimAskedAt = 0;
  /** When the pause was set, and when the call that learned of it had asked for its turn. */
  private pauseSetAt = 0;
  private pauseAskedAt = 0;
  /** When Redis lost its jobs, with the turns and the pause it knew. */
  private lostAt = 0;
  floods = 0;
  /** When the last pause of more than a day ends. */
  longFloodUntil = 0;
  /** Whether the chat was linked when the notification was last looked at, and a send skipped for it. */
  readonly foundLinked = new Map<string, boolean>();
  readonly foundUnlinked = new Set<string>();
  /** Deliveries that were over a day late when they ended, and those whose worker died in the call. */
  readonly endedLate = new Set<string>();
  readonly interrupted = new Set<string>();
  waitedInChat = 0;

  constructor(seed: number) {
    this.random = random(seed);
  }

  pick<T>(list: readonly T[]): T {
    return list[Math.floor(this.random() * list.length)]!;
  }

  say(line: string): void {
    this.story.push(`${new Date().toISOString().slice(5, 23)} ${line}`);
  }

  /** Redis loses what it holds; a run that has its turn already goes on with it. */
  loseRedis(): void {
    this.say('Redis lost its jobs');
    for (const [id, job] of this.jobs) if (job.state !== 'active') this.jobs.delete(id);
    Object.assign(this, { pausedUntil: 0, queueLimitedUntil: 0, chatFreeAt: 0 });
    this.lostAt = this.order += 1;
  }

  /**
   * Judges a claim by the pace. A turn given before a loss of Redis says nothing about one given after
   * it, so two claims are compared only when both turns are younger than the loss. For the same reason
   * a pause may come between a turn and its claim, when one of the two calls had its turn before the
   * loss. Whoever asked after the pause was set is always judged.
   */
  private judgePace(actor: Actor, id: string): void {
    const now = Date.now();
    const asked = this.askedAt.get(actor) ?? 0;
    const crossed = Math.min(asked, this.pauseAskedAt) < this.lostAt && asked < this.pauseSetAt;
    if (now < this.pausedUntil && !crossed) {
      this.problems.push(`${id.slice(-2)} left during a pause`);
    }
    const comparable = Math.min(asked, this.lastClaimAskedAt) >= this.lostAt;
    if (comparable && now - this.lastClaim < CHAT_STEP_MS) {
      this.problems.push(`${id.slice(-2)} too close`);
    }
    this.lastClaim = now;
    this.lastClaimAskedAt = asked;
  }

  /** What an actor does to the world happens at once, at a moment the story picks. */
  step<T>(actor: Actor, act: () => T): Promise<T> {
    return new Promise((resolve, reject) => {
      this.steps.push({
        actor,
        take: () => {
          try {
            resolve(act());
          } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        },
      });
    });
  }

  repository(actor: Actor): NotificationDeliveryRepository {
    const at = <T>(act: () => T) => this.step(actor, act);
    const waiting = (id: string) => {
      const row = this.rows.get(id);
      return row?.state === 'PENDING' ? row : undefined;
    };
    const place = (id: string, until: number) => {
      const row = waiting(id);
      if (row === undefined) return null;
      const taken = [...this.rows.values()]
        .filter((other) => other.id !== id && other.state === 'PENDING')
        .map(({ sendAfter }) => sendAfter)
        .sort((a, b) => a - b);
      // The first moment a full step away from all others.
      let free = until;
      for (const at of taken) {
        if (at >= free + HELD_SPACING_MS) break;
        if (at > free - HELD_SPACING_MS) free = at + HELD_SPACING_MS;
      }
      row.sendAfter = free;
      return new Date(row.sendAfter);
    };
    const end = (id: string, from: (row: Row) => boolean, state: State, reason: string | null) => {
      const row = this.rows.get(id);
      if (row === undefined || !from(row)) return false;
      if (past(row, DELIVERY_MAX_AGE_MS)) this.endedLate.add(id);
      Object.assign(row, { state, reason, updatedAt: Date.now() });
      this.say(`${actor.name}: ${id.slice(-2)} ${state} ${reason ?? ''}`);
      return true;
    };
    const open = (row: Row) =>
      row.state === 'SENDING' || (row.state === 'FAILED' && row.reason === 'unknown_outcome');
    /** The reads whose failure BullMQ does not make good: the job of the run sleeps already. */
    const blip = () => {
      const asleep = this.jobs.get(actor.jobId ?? '')?.state === 'delayed';
      if (!asleep || this.random() >= this.blipChance) return;
      this.blips += 1;
      this.say(`${actor.name}: the second look failed`);
      throw new Error('no database');
    };
    const past = (row: Row, ms: number) => row.sendAfter < Date.now() - ms;
    const repository = {
      findNotification: (id: string) =>
        at(() => {
          this.foundLinked.set(id, this.linkedAt !== null);
          return {
            userId: USER,
            type: 'mention',
            readAt: this.rows.get(id)?.read ? new Date() : null,
            createdAt: new Date(this.created.find((event) => event.id === id)!.at),
            user: {
              telegramChatId: this.linkedAt === null ? null : 1n,
              deactivatedAt: null,
              ...this.settings,
            },
          };
        }),
      open: async (id: string, _user: string, { external, sendAt }: DeliveryPlan) => {
        const created = await at(() => {
          if (this.rows.has(id)) return false;
          const sendAfter = sendAt.getTime();
          const row = { id, state: 'PENDING' as const, reason: null, read: false };
          this.rows.set(id, { ...row, sendAfter, updatedAt: Date.now() });
          return true;
        });
        if (created && external === 'deferred') await at(() => place(id, sendAt.getTime()));
        return at(() => {
          const row = this.rows.get(id)!;
          return { state: row.state, sendAfter: new Date(row.sendAfter), created };
        });
      },
      find: (id: string) =>
        at(() => {
          blip();
          const row = this.rows.get(id);
          return row && { userId: USER, state: row.state, sendAfter: new Date(row.sendAfter) };
        }),
      findQuietSettings: () =>
        at(() => {
          blip();
          return { ...this.settings };
        }),
      hold: (id: string, _user: string, until: Date) => at(() => place(id, until.getTime())),
      moveHeld: (_user: string, from: Date, now: Date) =>
        at(() => {
          const waiting = [...this.rows.values()].filter((row) => row.state === 'PENDING');
          const isHeld = (row: Row) => row.sendAfter > now.getTime();
          const due = waiting.filter((row) => !isHeld(row)).map(({ sendAfter }) => sendAfter);
          const near = waiting
            .filter((row) => isHeld(row) && row.sendAfter <= from.getTime() + HELD_SPACING_MS)
            .map(({ sendAfter }) => sendAfter);
          let place = Math.max(
            from.getTime(),
            Math.max(...due) + HELD_SPACING_MS,
            near.length > 0 ? Math.min(...near) : 0,
          );
          return waiting
            .sort((a, b) => a.id.localeCompare(b.id))
            .map((row) => {
              const held = row.sendAfter > now.getTime();
              if (held) {
                row.sendAfter = place;
                place += HELD_SPACING_MS;
              }
              return { notificationId: row.id, sendAfter: new Date(row.sendAfter), held };
            });
        }),
      claim: (id: string, _chat: bigint, quiet: QuietSettings) =>
        at(() => {
          const row = waiting(id);
          if (row === undefined || row.read || !sameSettings(quiet, this.settings)) return false;
          if (this.linkedAt === null) return false;
          this.judgePace(actor, id);
          if (past(row, DELIVERY_MAX_AGE_MS)) this.problems.push(`${id.slice(-2)} left a day late`);
          return end(id, () => true, 'SENDING', null);
        }),
      skip: (id: string, reason: string) =>
        at(() => end(id, (row) => row.state === 'PENDING', 'SKIPPED', reason)),
      sent: (id: string) => at(() => end(id, open, 'SENT', null)),
      putBack: (id: string) => at(() => end(id, open, 'PENDING', null)),
      blocked: (id: string) => at(() => end(id, open, 'SKIPPED', 'blocked')),
      rejected: (id: string) => at(() => end(id, open, 'FAILED', 'rejected')),
      countAhead: (id: string, _user: string, sendAfter: Date, now: Date) =>
        at(() => {
          this.waitedInChat += 1;
          const mine = sendAfter.getTime();
          return [...this.rows.values()].filter(
            (row) =>
              row.state === 'PENDING' &&
              row.sendAfter <= now.getTime() &&
              (row.sendAfter < mine || (row.sendAfter === mine && row.id < id)),
          ).length;
        }),
      fail: (id: string, reason: string) =>
        at(() => end(id, (row) => row.state === 'SENDING', 'FAILED', reason)),
      failInterrupted: (ms: number) =>
        at(
          () =>
            [...this.rows.values()].filter(
              (row) =>
                row.state === 'SENDING' &&
                row.updatedAt < Date.now() - ms &&
                end(row.id, () => true, 'FAILED', 'unknown_outcome'),
            ).length,
        ),
      giveUpOld: (ms: number) =>
        at(
          () =>
            [...this.rows.values()].filter(
              (row) =>
                row.state === 'PENDING' &&
                past(row, ms) &&
                end(row.id, () => true, 'FAILED', 'gave_up'),
            ).length,
        ),
      listOverdue: (ms: number) =>
        at(() =>
          [...this.rows.values()]
            .filter((row) => row.state === 'PENDING' && past(row, ms))
            .map((row) => ({ notificationId: row.id, sendAfter: new Date(row.sendAfter) })),
        ),
    };
    return repository as unknown as NotificationDeliveryRepository;
  }

  queue(actor: Actor): Queue<TelegramSendJob> {
    const at = <T>(act: () => T) => this.step(actor, act);
    const queue = {
      add: (_name: string, _data: unknown, options: { jobId: string; delay?: number }) =>
        at(() => {
          if (this.jobs.has(options.jobId)) return;
          const delay = options.delay ?? 0;
          this.jobs.set(options.jobId, {
            state: delay > 0 ? 'delayed' : 'waiting',
            runAt: Date.now() + delay,
            delay,
            attemptsMade: 0,
          });
        }),
      remove: (id: string) =>
        at(() => {
          // BullMQ does not remove a job that a worker holds.
          if (this.jobs.get(id)?.state !== 'active') this.jobs.delete(id);
        }),
      getJobState: (id: string) => at(() => this.jobs.get(id)?.state ?? 'unknown'),
      getJob: (id: string) =>
        at(() =>
          this.jobs.has(id)
            ? {
                delay: this.jobs.get(id)!.delay,
                processedOn: this.jobs.get(id)!.processedOn,
                changeDelay: (delay: number) =>
                  at(() => {
                    const job = this.jobs.get(id);
                    if (job?.state !== 'delayed') throw new Error('not in the delayed state');
                    Object.assign(job, { runAt: Date.now() + delay, delay });
                  }),
                isDelayed: () => at(() => this.jobs.get(id)?.state === 'delayed'),
              }
            : undefined,
        ),
    };
    return queue as unknown as Queue<TelegramSendJob>;
  }

  /** `notify.deliver`, for the job a failed second look leaves behind. */
  notifyQueue(actor: Actor): Queue {
    const add = (name: string) => this.step(actor, () => void this.events.push(name));
    return { add: () => add('changed') } as unknown as Queue;
  }

  /** What Telegram does with a call that is made now. */
  answer(): TelegramSendOutcome['kind'] {
    if (Date.now() < this.floodUntil) return 'paused';
    if (this.blocked) return 'gone';
    if (this.calm) return 'sent';
    const kind = this.pick(['sent', 'sent', 'refused', 'refused', 'unknown', 'paused'] as const);
    if (kind === 'paused') {
      const seconds = this.pick([1, 3, 37, 90, 1_200, 7_200, 26 * 3_600]);
      this.floods += 1;
      this.floodUntil = Date.now() + seconds * 1_000;
      if (seconds * 1_000 > DELIVERY_MAX_AGE_MS) this.longFloodUntil = this.floodUntil;
    }
    return kind;
  }

  /** Telegram: the message leaves when the call is made, whatever the worker hears of it. */
  sender(actor: Actor): TelegramSender {
    const send = () => {
      const id = actor.jobId!.slice(3);
      return this.step(actor, () => {
        const kind = this.answer();
        this.say(`${actor.name}: call ${id.slice(-2)} → ${kind}`);
        const calls = this.calls.get(id) ?? [];
        if (calls.some((earlier) => earlier !== 'refused' && earlier !== 'paused')) {
          this.problems.push(`${id.slice(-2)} was sent twice`);
        }
        this.calls.set(id, [...calls, kind]);
        this.callTimes.push(Date.now());
        return { kind, reason: 'model', ms: Math.min(this.floodUntil - Date.now(), MAX_PAUSE_MS) };
      });
    };
    return { enabled: true, send } as unknown as TelegramSender;
  }

  /** `TelegramPace` and the limit it sets on the queue. */
  pace(actor: Actor): TelegramPace {
    const pace = {
      take: () =>
        this.step(actor, (): TelegramTurn => {
          const now = Date.now();
          this.askedAt.set(actor, (this.order += 1));
          if (now < this.pausedUntil) {
            this.queueLimitedUntil = this.pausedUntil;
            return { kind: 'paused' };
          }
          if (now < this.chatFreeAt) return { kind: 'busy', ms: this.chatFreeAt - now };
          this.chatFreeAt = now + CHAT_STEP_MS;
          return { kind: 'free' };
        }),
      began: () => {
        this.chatFreeAt = Date.now() + CHAT_STEP_MS;
      },
      pause: (ms: number) =>
        this.step(actor, () => {
          this.pausedUntil = Math.max(this.pausedUntil, Date.now() + ms);
          this.pauseSetAt = this.order += 1;
          this.pauseAskedAt = this.askedAt.get(actor) ?? 0;
          this.queueLimitedUntil = this.pausedUntil;
        }),
    };
    return pace as unknown as TelegramPace;
  }

  links(actor: Actor): TelegramLinkService {
    const unlinkChat = (_chat: bigint, before: Date) =>
      this.step(actor, () => {
        if (this.linkedAt === null || this.linkedAt > before.getTime()) return false;
        this.say(`${actor.name}: unlinked`);
        this.linkedAt = null;
        return true;
      });
    return { unlinkChat } as unknown as TelegramLinkService;
  }

  /** The person blocks the bot, or comes back; without a link they make one. */
  block(): void {
    this.blocked = !this.blocked;
    if (this.blocked) this.blocks += 1;
    // Nobody links a chat within the millisecond a send began in.
    else this.linkedAt ??= Date.now() + 1;
    this.say(this.blocked ? 'the bot is blocked' : 'the person is back');
  }

  start(name: string, run: (actor: Actor) => Promise<void>, jobId?: string): void {
    const actor: Actor = { name, dead: false, done: false, ...(jobId && { jobId }) };
    this.actors.push(actor);
    void run(actor).then(
      () => {
        actor.done = true;
      },
      // BullMQ tries a failed job again. The only error there is here is a job that would not move.
      (error: unknown) => {
        if (!String(error).includes('not in the delayed state')) this.problems.push(String(error));
        this.repeat(actor);
        actor.done = true;
      },
    );
  }

  /** A job of `notify.deliver`; BullMQ repeats one that failed or whose worker died. */
  deliver(name: 'created' | 'reschedule' | 'sweep', id?: string): void {
    this.start(`${name}${id ? ` ${id.slice(-4)}` : ''}`, async (actor) => {
      const deliveries = this.repository(actor);
      const sends = this.queue(actor);
      const schedules = new DeliveryScheduleService(deliveries, sends, this.notifyQueue(actor));
      const processor = new NotificationDeliveryProcessor(
        deliveries,
        this.sender(actor),
        schedules,
        {} as Queue,
        sends,
      );
      const data = name === 'created' ? { notificationId: id } : { userId: USER };
      await processor.process({ name, data } as unknown as Job);
    });
  }

  /** A worker takes a waiting job of `telegram.send`, and BullMQ does with it what it does. */
  send(jobId: string): void {
    const job = this.jobs.get(jobId)!;
    job.state = 'active';
    job.processedOn = Date.now();
    this.start(
      `send ${jobId.slice(-2)}`,
      async (actor) => {
        const deliveries = this.repository(actor);
        const schedules = new DeliveryScheduleService(
          deliveries,
          this.queue(actor),
          this.notifyQueue(actor),
        );
        const compose = () =>
          this.step(actor, () => {
            const id = jobId.slice(3);
            if (this.rows.get(id)?.read) return { skip: 'read' as const };
            if (this.linkedAt !== null) return { chatId: 1n, text: 'x' };
            this.foundUnlinked.add(id);
            return { skip: 'not_linked' as const };
          });
        const processor = new TelegramSendProcessor(
          deliveries,
          { compose } as unknown as TelegramMessageService,
          this.sender(actor),
          schedules,
          this.pace(actor),
          this.links(actor),
        );
        const attempts = 5;
        try {
          await processor.process({
            id: jobId,
            data: { notificationId: jobId.slice(3) },
            attemptsMade: job.attemptsMade,
            opts: { attempts },
            moveToDelayed: (runAt: number) =>
              this.step(actor, () => {
                Object.assign(job, { state: 'delayed', runAt, delay: runAt - Date.now() });
              }),
          } as unknown as Job<TelegramSendJob, TelegramSendResult>);
          await this.step(actor, () => this.jobs.get(jobId) === job && this.jobs.delete(jobId));
        } catch (error) {
          if (error instanceof DelayedError) return;
          await this.step(actor, () => {
            if (this.jobs.get(jobId) !== job) return;
            if (error instanceof RateLimitError) {
              job.state = 'waiting';
              return;
            }
            job.attemptsMade += 1;
            const backoff = 5_000 * 2 ** (job.attemptsMade - 1);
            if (job.attemptsMade >= attempts) this.jobs.delete(jobId);
            else {
              const runAt = Date.now() + backoff;
              Object.assign(job, { state: 'delayed', runAt, delay: backoff });
            }
          });
        }
      },
      jobId,
    );
  }

  /** Lets every promise that can go on do so, until all actors wait for a step. */
  async settle(): Promise<void> {
    for (let turn = 0; turn < 12; turn += 1) await Promise.resolve();
  }

  /** Takes one waiting step. False when there is none. */
  async advance(): Promise<boolean> {
    this.steps = this.steps.filter(({ actor }) => !actor.dead);
    if (this.steps.length === 0) return false;
    const [step] = this.steps.splice(Math.floor(this.random() * this.steps.length), 1);
    const sending = new Set(
      [...this.rows.values()].filter(({ state }) => state === 'SENDING').map(({ id }) => id),
    );
    step!.take();
    // A claim lets the message out, so that is the moment quiet time is judged at.
    for (const row of this.rows.values()) {
      if (row.state !== 'SENDING' || sending.has(row.id)) continue;
      if (planSend(this.settings, new Date()).external === 'deferred') {
        this.problems.push(`${row.id.slice(-2)} left in quiet time`);
      }
    }
    await this.settle();
    return true;
  }

  busy(): boolean {
    return this.actors.some(({ dead, done }) => !dead && !done);
  }

  /** Delayed jobs whose time has come wait for a worker, as BullMQ does before it hands out a job. */
  promote(): void {
    for (const job of this.jobs.values()) {
      if (job.state === 'delayed' && job.runAt <= Date.now()) {
        Object.assign(job, { state: 'waiting', delay: 0 });
      }
    }
  }

  waiting(): string[] {
    this.promote();
    if (Date.now() < this.queueLimitedUntil) return [];
    return [...this.jobs].filter(([, job]) => job.state === 'waiting').map(([id]) => id);
  }

  change(): void {
    const now = Date.now();
    const hours = { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' };
    const next = this.pick<Partial<QuietSettings>>([
      { dndUntil: new Date(now + HOUR) },
      { dndUntil: new Date(now + 30 * HOUR) },
      { dndUntil: null },
      { dndUntil: null },
      { workHours: hours },
      { workHours: { ...hours, start: '11:00', end: '12:00' } },
      { workHours: null },
      { tz: this.pick(['UTC', 'Asia/Tokyo', 'America/Chicago']) },
    ]);
    this.settings = { ...this.settings, ...next };
    this.events.push('changed');
    this.say(`settings ${JSON.stringify(this.settings)}`);
  }

  notify(): void {
    this.made += 1;
    const id = idOf(this.made);
    this.created.push({ id, at: Date.now() });
    this.events.push(id);
  }

  /** The relay: an event becomes a job, and so again if the worker with the job died. */
  relay(): void {
    const [event] = this.events.splice(Math.floor(this.random() * this.events.length), 1);
    if (event === undefined) return;
    if (event === 'changed') this.deliver('reschedule');
    else this.deliver('created', event);
  }

  /** The job of `notify.deliver` runs again; a sweep has its next minute. */
  repeat({ name }: Actor): void {
    if (name.startsWith('created')) this.events.push(idOf(Number(name.slice(-4))));
    if (name.startsWith('reschedule')) this.events.push('changed');
  }

  die(): void {
    const alive = this.actors.filter(({ dead, done }) => !dead && !done);
    if (alive.length === 0) return;
    const actor = this.pick(alive);
    actor.dead = true;
    this.deaths += 1;
    this.say(`${actor.name}: worker died`);
    const held = actor.jobId?.slice(3) ?? '';
    if (this.rows.get(held)?.state === 'SENDING') this.interrupted.add(held);
    this.repeat(actor);
    const job = actor.jobId === undefined ? undefined : this.jobs.get(actor.jobId);
    // The lock of the dead runs out and the job is handed out again; a sleeping one just sleeps.
    if (job?.state === 'active') job.state = 'waiting';
  }

  /** Runs everything that can run now to its end. */
  async drain(): Promise<void> {
    for (;;) {
      if (await this.advance()) continue;
      if (this.events.length > 0) this.relay();
      else {
        const [next] = this.waiting();
        if (next === undefined) return;
        this.send(next);
      }
      await this.settle();
    }
  }

  async tick(ms: number): Promise<void> {
    vi.setSystemTime(Date.now() + ms);
    await this.settle();
  }

  /** A longer time for workers that work: each job runs when its time comes. */
  async pass(ms: number): Promise<void> {
    const end = Date.now() + ms;
    this.deliver('sweep');
    await this.drain();
    for (;;) {
      const due = Math.min(...[...this.jobs.values()].map(({ runAt }) => runAt));
      const next = Math.max(due, this.queueLimitedUntil);
      if (next > end) break;
      await this.tick(Math.max(0, next - Date.now()));
      await this.drain();
    }
    await this.tick(end - Date.now());
  }
}

async function story(seed: number, faults: boolean): Promise<World> {
  vi.setSystemTime(START);
  const world = new World(seed);
  const notifications = 1 + Math.floor(world.random() * 4);
  for (let turn = 0; turn < 160; turn += 1) {
    const dice = world.random();
    if (dice < 0.03 && world.created.length < notifications) world.notify();
    else if (dice < 0.07) world.change();
    else if (dice < 0.15) world.relay();
    else if (dice < 0.25) {
      const free = world.waiting();
      if (free.length > 0) world.send(world.pick(free));
    } else if (dice < 0.27) world.deliver('sweep');
    else if (dice < 0.28 && world.rows.size > 0) world.pick([...world.rows.values()]).read = true;
    else if (dice < 0.3 && faults) world.die();
    else if (dice < 0.305 && faults) {
      world.loseRedis();
    } else if (dice < 0.31) world.block();
    else if (dice < 0.36 && !world.busy()) {
      // Time passes between runs; within one it is milliseconds, and the clock is read once more.
      const passes = world.pick([5_000, MINUTE, HOUR, 9 * HOUR]);
      // Hours pass for workers that work: what an outage of a day does is a rule of UL-356.
      if (passes >= HOUR) await world.pass(passes);
      else await world.tick(passes);
    } else await world.advance();
    await world.settle();
  }
  if (world.blocked && world.random() < 0.5) world.block();
  while (world.created.length < notifications) world.notify();
  world.calm = true;
  await world.drain();
  return world;
}

/** Lets time pass, with sweeps, until every delivery is over. */
async function wait(world: World): Promise<void> {
  for (let round = 0; round < 200; round += 1) {
    const open = [...world.rows.values()].filter(
      ({ state }) => state === 'PENDING' || state === 'SENDING',
    );
    if (open.length === 0) return;
    await world.pass(HOUR);
    await world.pass(DELIVERY_SWEEP_GRACE_MS + MINUTE);
  }
}

function check(world: World, seed: number): void {
  const context = `seed ${String(seed)}\n${world.story.join('\n')}`;
  expect(world.problems, context).toEqual([]);
  for (const { id } of world.created) {
    const row = world.rows.get(id);
    const calls = world.calls.get(id) ?? [];
    const why = `${id.slice(-2)} ended ${row?.state ?? 'without a row'} ${row?.reason ?? ''}, ${context}`;
    const isFine =
      (row?.state === 'SENT' && calls.at(-1) === 'sent') ||
      (row?.state === 'SKIPPED' && row.reason === 'read' && row.read) ||
      // Five refusals, or a call without an answer: rules of UL-356.
      (row?.state === 'FAILED' &&
        row.reason === 'gave_up' &&
        calls.filter((kind) => kind === 'refused').length >= 5) ||
      // A pause of the bot that took longer than a day (UL-357).
      (['gave_up', 'too_old'].includes(row?.reason ?? '') &&
        world.endedLate.has(id) &&
        world.longFloodUntil > row!.sendAfter) ||
      (row?.state === 'SKIPPED' && row.reason === 'blocked' && calls.at(-1) === 'gone') ||
      (row === undefined && world.foundLinked.get(id) === false) ||
      (row?.state === 'SKIPPED' && row.reason === 'not_linked' && world.foundUnlinked.has(id)) ||
      (row?.state === 'FAILED' &&
        row.reason === 'unknown_outcome' &&
        (calls.includes('unknown') || world.interrupted.has(id)));
    expect(isFine, why).toBe(true);
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: START });
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(Logger.prototype, level).mockReturnValue(undefined);
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('quiet time in a random order (UL-358)', () => {
  it('without deaths: nothing in quiet time, nothing twice, nothing lost, nothing late', async () => {
    let held = 0;
    let blips = 0;
    let floods = 0;
    let blocks = 0;
    let waited = 0;
    for (let seed = 1; seed <= 1_500; seed += 1) {
      const world = await story(seed, false);
      const now = new Date();
      const allowed = planSend(world.settings, now).sendAt.getTime();
      for (const row of world.rows.values()) {
        if (row.state !== 'PENDING') continue;
        const job = world.jobs.get(telegramJobId(row.id));
        const late = `seed ${String(seed)}, ${row.id.slice(-2)}\n${world.story.join('\n')}`;
        // It waits for the end of the pause, and checks everything then.
        if (now.getTime() < world.pausedUntil) continue;
        expect(job?.state, late).toBe('delayed');
        // Between two tries, or asleep until the end of quiet time and its place in the queue.
        const steps = world.created.length * HELD_SPACING_MS + CHAT_STEP_MS;
        const latest = allowed + LONGEST_BACKOFF_MS + steps;
        expect(job!.runAt, late).toBeLessThanOrEqual(latest);
        if (allowed > now.getTime()) held += 1;
      }
      blips += world.blips;
      floods += world.floods;
      blocks += world.blocks;
      waited += world.waitedInChat;
      await wait(world);
      check(world, seed);
    }
    // The stories do reach the states they are about.
    expect(held).toBeGreaterThan(200);
    expect(blips).toBeGreaterThan(200);
    expect(Math.min(floods, blocks, waited)).toBeGreaterThan(100);
  }, 120_000);

  it('with dying workers and a Redis that forgets: late at most, never lost or twice', async () => {
    let deaths = 0;
    const seeds = Array.from({ length: 1_500 }, (_, n) => 10_001 + n);
    // In the last one Redis loses its data between a turn and its claim.
    for (const seed of [...seeds, 2_019_525]) {
      const world = await story(seed, true);
      await wait(world);
      check(world, seed);
      deaths += world.deaths;
    }
    expect(deaths).toBeGreaterThan(200);
  }, 120_000);

  it('long quiet periods with hundreds of messages give each a time of its own', async () => {
    for (const seed of [1, 2, 3]) {
      vi.setSystemTime(START);
      const world = new World(seed);
      world.calm = true;
      const spaced = () => {
        const times = [...world.rows.values()]
          .filter(({ state }) => state === 'PENDING')
          .map(({ sendAfter }) => sendAfter)
          .sort((a, b) => a - b);
        const steps = times.slice(1).map((time, n) => time - times[n]!);
        expect(Math.min(...steps), `seed ${String(seed)}`).toBeGreaterThanOrEqual(HELD_SPACING_MS);
      };
      world.settings = { ...world.settings, dndUntil: new Date(START + 60 * HOUR) };
      for (let n = 0; n < 450; n += 1) {
        world.notify();
        // Two at a time now and then: their steps mix.
        if (world.random() < 0.7) await world.drain();
        // One that is gone leaves a gap.
        if (world.random() < 0.02) {
          const { id } = world.pick(world.created);
          if (world.rows.delete(id)) {
            world.jobs.delete(telegramJobId(id));
            world.created.splice(
              world.created.findIndex((one) => one.id === id),
              1,
            );
          }
        }
        if (n === 300) {
          world.settings = { ...world.settings, dndUntil: new Date(START + 50 * HOUR) };
          world.events.push('changed');
        }
      }
      await world.drain();
      spaced();
      await world.pass(50 * HOUR - 1);
      expect(world.calls.size).toBe(0);
      await world.pass(HOUR);
      expect(world.calls.size).toBe(world.created.length);
      check(world, seed);
    }
  }, 120_000);

  it('a second look that fails while quiet time ends leaves no message asleep', async () => {
    let missed = 0;
    for (let seed = 1; seed <= 500; seed += 1) {
      vi.setSystemTime(START);
      const world = new World(seed);
      world.calm = true;
      world.blipChance = 1;
      world.notify();
      world.relay();
      while (world.waiting().length === 0) await world.settle().then(() => world.advance());
      world.settings = { ...world.settings, dndUntil: new Date(START + 8 * HOUR) };
      world.send(world.waiting()[0]!);
      // The change comes somewhere in the run, and its event is handled at once.
      for (let steps = Math.floor(world.random() * 6); steps > 0; steps -= 1) {
        await world.settle();
        await world.advance();
      }
      world.settings = { ...world.settings, dndUntil: null };
      world.deliver('reschedule');
      await world.settle();
      await world.drain();
      missed += world.blips;
      await world.pass(MINUTE);
      check(world, seed);
      expect([...world.rows.values()][0]?.state, `seed ${String(seed)}`).toBe('SENT');
    }
    expect(missed).toBeGreaterThan(50);
  });

  it('a short quiet time that ends while a job is put to sleep leaves no message asleep', async () => {
    for (let seed = 1; seed <= 500; seed += 1) {
      vi.setSystemTime(START);
      const world = new World(seed);
      world.calm = true;
      world.blipChance = 0;
      world.notify();
      world.relay();
      while (world.waiting().length === 0) await world.settle().then(() => world.advance());
      world.settings = { ...world.settings, dndUntil: new Date(START + LONGEST_BACKOFF_MS / 2) };
      world.send(world.waiting()[0]!);
      for (let steps = Math.floor(world.random() * 6); steps > 0; steps -= 1) {
        await world.settle();
        await world.advance();
      }
      world.settings = { ...world.settings, dndUntil: null };
      world.deliver('reschedule');
      await world.settle();
      // No time passes.
      await world.drain();
      check(world, seed);
      expect([...world.rows.values()][0]?.state, `seed ${String(seed)}`).toBe('SENT');
    }
  });

  it('events that come again while the held messages leave do not bring them closer', async () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      vi.setSystemTime(START);
      const world = new World(seed);
      world.calm = true;
      world.settings = { ...world.settings, dndUntil: new Date(START + 8 * HOUR) };
      for (let n = 0; n < 6; n += 1) world.notify();
      await world.drain();
      await world.tick(MINUTE);
      world.settings = { ...world.settings, dndUntil: null };
      world.events.push('changed');
      // Every job runs the moment it is due; between them the same change is handled again.
      for (let ms = 0; ms < 20_000 && world.callTimes.length < 6;) {
        await world.drain();
        if (world.random() < 0.7) world.events.push('changed');
        const next = Math.min(...[...world.jobs.values()].map(({ runAt }) => runAt)) - Date.now();
        const passes = Math.min(next, 1 + Math.floor(world.random() * 900));
        if (Number.isFinite(passes)) await world.tick(passes);
        ms += passes;
      }
      expect(world.callTimes, `seed ${String(seed)}`).toHaveLength(6);
      const steps = world.callTimes.slice(1).map((time, n) => time - world.callTimes[n]!);
      expect(Math.min(...steps), `seed ${String(seed)}`).toBeGreaterThanOrEqual(HELD_SPACING_MS);
      expect([...world.calls.keys()]).toEqual(world.created.map(({ id }) => id));
    }
  });

  it('a night of held messages leaves one by one, the oldest first', async () => {
    vi.setSystemTime(START);
    const world = new World(1);
    world.calm = true;
    world.settings = { ...world.settings, dndUntil: new Date(START + 8 * HOUR) };
    for (let n = 0; n < 20; n += 1) {
      world.notify();
      await world.drain();
    }
    const times = [...world.rows.values()].map(({ sendAfter }) => sendAfter - START - 8 * HOUR);
    expect(times).toEqual(Array.from({ length: 20 }, (_, n) => n * HELD_SPACING_MS));
    // Longer than the age cap: quiet time is not lateness.
    world.settings = { ...world.settings, dndUntil: new Date(START + 2 * DELIVERY_MAX_AGE_MS) };
    world.events.push('changed');
    await world.drain();
    await world.tick(2 * DELIVERY_MAX_AGE_MS - MINUTE);
    world.deliver('sweep');
    await world.drain();
    expect(world.calls.size).toBe(0);
    await world.pass(MINUTE + 20 * HELD_SPACING_MS);
    expect([...world.rows.values()].every(({ state }) => state === 'SENT')).toBe(true);
    expect([...world.calls.keys()]).toEqual(world.created.map(({ id }) => id));
  });
});

describe('the check of a story', () => {
  /** One notification, handled while the chat is linked or not. */
  async function one(linked: boolean): Promise<{ world: World; id: string }> {
    vi.setSystemTime(START);
    const world = new World(1);
    world.calm = true;
    if (!linked) world.linkedAt = null;
    world.notify();
    await world.drain();
    return { world, id: world.created[0]!.id };
  }

  it('takes a missing row only for a notification that was handled without a link', async () => {
    const unlinked = await one(false);
    expect(unlinked.world.rows.size).toBe(0);
    check(unlinked.world, 1);

    // The bot was blocked once, but not when this one was handled.
    const { world, id } = await one(true);
    world.blocks = 1;
    check(world, 1);
    world.rows.delete(id);
    expect(() => {
      check(world, 1);
    }).toThrow('ended without a row');
    world.rows.set(id, {
      ...{ id, state: 'SKIPPED', reason: 'not_linked', read: false },
      ...{ sendAfter: START, updatedAt: START },
    });
    expect(() => {
      check(world, 1);
    }).toThrow('ended SKIPPED not_linked');
  });

  it('takes a delivery as given up only after its own day or its own refusals', async () => {
    const { world, id } = await one(true);
    // The bot is in a pause of more than a day, and this one has just come.
    world.longFloodUntil = START + 2 * DELIVERY_MAX_AGE_MS;
    const row = world.rows.get(id)!;
    world.calls.set(id, ['paused']);
    for (const [state, reason] of [
      ['FAILED', 'gave_up'],
      ['SKIPPED', 'too_old'],
    ] as const) {
      Object.assign(row, { state, reason });
      expect(() => {
        check(world, 1);
      }).toThrow(`ended ${state} ${reason}`);
    }
    // Nor is the death of another worker an excuse.
    world.deaths = 1;
    Object.assign(row, { state: 'FAILED', reason: 'unknown_outcome' });
    expect(() => {
      check(world, 1);
    }).toThrow('ended FAILED unknown_outcome');
    world.calls.set(
      id,
      Array.from({ length: 5 }, () => 'refused' as const),
    );
    Object.assign(row, { reason: 'gave_up' });
    check(world, 1);
  });
});

describe('the pace of the bot (UL-357)', () => {
  /** `count` messages whose time came while nobody worked: all their jobs wait. */
  async function backlog(seed: number, count: number): Promise<World> {
    vi.setSystemTime(START);
    const world = new World(seed);
    world.calm = true;
    world.settings = { ...world.settings, dndUntil: new Date(START + HOUR) };
    for (let n = 0; n < count; n += 1) {
      world.notify();
      await world.drain();
    }
    await world.tick(HOUR + count * HELD_SPACING_MS);
    return world;
  }

  /** The runs of `telegram.send` so far. */
  const runs = (world: World) => world.actors.filter(({ name }) => name.startsWith('send'));

  it('a long backlog leaves one by one, the oldest first, and without idle runs', async () => {
    const world = await backlog(1, 300);
    const start = Date.now();
    // `pass` begins with a sweep: it does not wake what waits for its place.
    for (let minute = 0; minute < 15; minute += 1) await world.pass(MINUTE);
    expect([...world.rows.values()].every(({ state }) => state === 'SENT')).toBe(true);
    expect([...world.calls.keys()]).toEqual(world.created.map(({ id }) => id));
    const steps = world.callTimes.slice(1).map((time, n) => time - world.callTimes[n]!);
    expect(Math.min(...steps)).toBeGreaterThanOrEqual(CHAT_STEP_MS);
    expect(world.callTimes.at(-1)! - start).toBeLessThanOrEqual(300 * HELD_SPACING_MS);
    expect(runs(world).length).toBeLessThanOrEqual(2 * 300);
  });

  it('a pause in the middle of it stops everything, and no burst follows', async () => {
    for (let seed = 1; seed <= 50; seed += 1) {
      const world = await backlog(seed, 20);
      await world.pass(Math.floor(world.random() * 20_000));
      const pauseMs = world.pick([3_000, 37_000, 10 * MINUTE]);
      world.floodUntil = Date.now() + pauseMs;
      const from = world.callTimes.length;
      await world.pass(pauseMs + 20 * HELD_SPACING_MS + CHAT_STEP_MS);
      const context = `seed ${String(seed)}\n${world.story.join('\n')}`;
      check(world, seed);
      expect(
        [...world.rows.values()].every(({ state }) => state === 'SENT'),
        context,
      ).toBe(true);
      // One call learns of the pause. The next comes when it is over.
      const during = world.callTimes.slice(from).filter((time) => time < world.floodUntil);
      expect(during.length, context).toBeLessThanOrEqual(1);
      expect([...world.jobs.values()]).toEqual([]);
    }
  });

  it('a pause longer than the cap costs one call an hour, no try, and ends without a burst', async () => {
    const world = await backlog(1, 20);
    const from = Date.now();
    world.floodUntil = from + 5 * HOUR + 30 * MINUTE;
    await world.pass(5 * HOUR + MINUTE);
    // One call each time the cap runs out, and nothing in between.
    expect(world.callTimes.map((time) => time - from)).toEqual(
      Array.from({ length: 6 }, (_, n) => n * MAX_PAUSE_MS),
    );
    expect([...world.jobs.values()].map(({ attemptsMade }) => attemptsMade)).toEqual(
      Array.from({ length: 20 }, () => 0),
    );
    await world.pass(HOUR);
    check(world, 1);
    expect([...world.rows.values()].every(({ state }) => state === 'SENT')).toBe(true);
    const sent = world.callTimes.slice(6);
    expect(sent).toHaveLength(20);
    const steps = sent.slice(1).map((time, n) => time - sent[n]!);
    expect(Math.min(...steps)).toBeGreaterThanOrEqual(CHAT_STEP_MS);
  });
});
