// The states of one delivery (UL-356), with fakes: what a run does in each, and after each answer. The
// same on a real database and queue is test/integration/telegram-delivery.int-spec.ts.
import { Logger } from '@nestjs/common';
import { DelayedError, type Job, RateLimitError } from 'bullmq';
import { HttpError } from 'grammy';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TelegramLinkService } from '../../telegram/telegram-link.service.js';
import { TelegramSender } from '../../telegram/telegram-sender.js';
import type { DeliveryScheduleService } from './delivery-schedule.service.js';
import {
  DELIVERY_MAX_AGE_MS,
  HELD_SPACING_MS,
  type QuietSettings,
  type TelegramSendJob,
  telegramJobOptions,
} from './delivery.js';
import type { NotificationDeliveryRepository } from './notification-delivery.repository.js';
import type { TelegramMessage, TelegramMessageService } from './telegram-message.service.js';
import type { TelegramPace, TelegramTurn } from './telegram-pace.js';
import { TelegramSendProcessor, type TelegramSendResult } from './telegram-send.processor.js';

const ID = '0193b3a0-7c1e-7000-8000-000000000030';
const USER = '0193b3a0-7c1e-7000-8000-0000000000b2';
const ALWAYS: QuietSettings = { dndUntil: null, tz: 'UTC', workHours: null };
const quietUntil = (at: Date): QuietSettings => ({ ...ALWAYS, dndUntil: at });
const TOKEN = `737373:${'unit-fake-telegram-token'.padEnd(35, 'w')}`;
const TEXT = 'Ann assigned you WEB-1: Secret plan';
const SENT = { ok: true, result: {} };
/** Not about the person: a wrong token of ours. */
const REFUSED = { ok: false, error_code: 401, description: 'Unauthorized' };
const flood = (retry_after: number) => ({
  ok: false,
  error_code: 429,
  description: `Too Many Requests: retry after ${String(retry_after)}`,
  parameters: { retry_after },
});
const BLOCKED = {
  ok: false,
  error_code: 403,
  description: 'Forbidden: bot was blocked by the user',
};

type State = NonNullable<Awaited<ReturnType<NotificationDeliveryRepository['find']>>>['state'];

function setup({
  state = 'PENDING',
  message = { chatId: 1n, text: TEXT },
  claimed = true,
  sendAfter = new Date(),
  answer = () => Promise.resolve(SENT),
  token = TOKEN,
  quiet = [ALWAYS],
  turns = [{ kind: 'free' }],
  ahead = 0,
}: {
  state?: State | null;
  message?: TelegramMessage;
  claimed?: boolean;
  sendAfter?: Date;
  answer?: () => Promise<unknown>;
  token?: string;
  /** The settings of each read; the last one stays. */
  quiet?: QuietSettings[];
  /** What each question for a turn is answered; the last one stays. */
  turns?: TelegramTurn[];
  /** Older messages to the person that are due too. */
  ahead?: number;
} = {}) {
  const steps: string[] = [];
  const step = <T>(name: string, result: T) =>
    vi.fn((_id: string, reason?: string) => {
      steps.push(reason === undefined ? name : `${name} ${reason}`);
      return Promise.resolve(result);
    });
  const deliveries = {
    find: vi.fn().mockResolvedValue(state === null ? null : { userId: USER, state, sendAfter }),
    findQuietSettings: vi.fn(() =>
      Promise.resolve(quiet.length > 1 ? quiet.shift()! : (quiet[0] ?? null)),
    ),
    hold: vi.fn((_id: string, _user: string, until: Date) => {
      steps.push('hold');
      return Promise.resolve<Date | null>(until);
    }),
    claim: vi.fn((_id: string, chatId: bigint) => {
      steps.push(`claim ${String(chatId)}`);
      return Promise.resolve(claimed);
    }),
    skip: step('skip', undefined),
    sent: step('sent', undefined),
    putBack: step('put back', undefined),
    blocked: step('blocked', undefined),
    rejected: step('rejected', undefined),
    countAhead: vi.fn().mockResolvedValue(ahead),
    fail: step('fail', true),
  };
  const compose = step('compose', message);
  const recheck = vi.fn<DeliveryScheduleService['recheckHeld']>(() => {
    steps.push('recheck');
    return Promise.resolve();
  });
  const rescheduleLater = vi.fn<DeliveryScheduleService['rescheduleLater']>(() => {
    steps.push('later');
    return Promise.resolve();
  });
  const moveToDelayed = vi.fn<Job['moveToDelayed']>(() => {
    steps.push('sleep');
    return Promise.resolve();
  });
  const pace = {
    take: vi.fn((chatId: bigint) => {
      steps.push(`turn ${String(chatId)}`);
      return Promise.resolve(turns.length > 1 ? turns.shift()! : turns[0]!);
    }),
    began: vi.fn((chatId: bigint) => {
      steps.push(`began ${String(chatId)}`);
    }),
    pause: vi.fn((ms: number) => {
      steps.push(`pause ${String(ms)}`);
      return Promise.resolve();
    }),
  };
  const unlinkChat = vi.fn<TelegramLinkService['unlinkChat']>(() => {
    steps.push('unlink');
    return Promise.resolve(true);
  });
  const sender = new TelegramSender({ get: () => token } as never);
  sender.api?.config.use(() => {
    steps.push('call');
    return answer() as never;
  });
  const processor = new TelegramSendProcessor(
    deliveries as unknown as NotificationDeliveryRepository,
    { compose } as unknown as TelegramMessageService,
    sender,
    { recheckHeld: recheck, rescheduleLater } as unknown as DeliveryScheduleService,
    pace as unknown as TelegramPace,
    { unlinkChat } as unknown as TelegramLinkService,
  );
  const job = (attemptsMade = 0) =>
    ({
      id: `tg-${ID}`,
      data: { notificationId: ID },
      attemptsMade,
      opts: telegramJobOptions(ID),
      moveToDelayed,
    }) as unknown as Job<TelegramSendJob, TelegramSendResult>;
  return {
    steps,
    deliveries,
    compose,
    recheck,
    rescheduleLater,
    moveToDelayed,
    pace,
    unlinkChat,
    processor,
    run: (attemptsMade?: number) => processor.process(job(attemptsMade), 'lock'),
  };
}

let logged: () => string;

beforeEach(() => {
  const spies = (['log', 'warn', 'error'] as const).map((level) =>
    vi.spyOn(Logger.prototype, level).mockReturnValue(undefined),
  );
  logged = () => JSON.stringify(spies.map((spy) => spy.mock.calls));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('TelegramSendProcessor (UL-356)', () => {
  it('claims the row as the last step before the call', async () => {
    const { steps, run } = setup();
    await expect(run()).resolves.toBe('sent');
    expect(steps).toEqual(['compose', 'turn 1', 'claim 1', 'began 1', 'call', 'sent']);
  });

  it.each(['SENT', 'SKIPPED', 'FAILED', null] as const)('does nothing for %s', async (state) => {
    const { steps, run } = setup({ state });
    await expect(run()).resolves.toBe('done');
    expect(steps).toEqual([]);
  });

  it('never repeats a call that was started and lost its end', async () => {
    const { steps, run } = setup({ state: 'SENDING' });
    await expect(run()).resolves.toBe('unknown_outcome');
    expect(steps).toEqual(['fail unknown_outcome']);
  });

  it('makes no call when another worker claimed the row first', async () => {
    const { deliveries, steps, run } = setup({ claimed: false });
    deliveries.find
      .mockResolvedValueOnce({ userId: USER, state: 'PENDING', sendAfter: new Date() })
      .mockResolvedValueOnce({ userId: USER, state: 'SENDING', sendAfter: new Date() });
    await expect(run()).resolves.toBe('done');
    // Nor is the other worker's call taken for an interrupted one.
    expect(steps).toEqual(['compose', 'turn 1', 'claim 1']);
  });

  it('skips what changed between the text and the claim', async () => {
    const { compose, steps, run } = setup({ claimed: false });
    compose
      .mockResolvedValueOnce({ chatId: 1n, text: TEXT })
      .mockResolvedValueOnce({ skip: 'read' });
    await expect(run()).resolves.toBe('skipped');
    expect(steps).toEqual(['turn 1', 'claim 1', 'skip read']);
  });

  it('starts over a few times when things keep changing, then leaves it to the next try', async () => {
    const { steps, run } = setup({ claimed: false });
    await expect(run()).rejects.toThrow('changed again and again');
    expect(steps.filter((step) => step === 'claim 1')).toHaveLength(5);
    expect(steps).not.toContain('call');
  });

  it('skips without a claim what must not be sent', async () => {
    const { steps, run } = setup({ message: { skip: 'no_access' } });
    await expect(run()).resolves.toBe('skipped');
    expect(steps).toEqual(['compose', 'skip no_access']);
  });

  it('skips without a bot, and what is a day late', async () => {
    const off = setup({ token: '' });
    await off.run();
    expect(off.steps).toEqual(['skip no_bot']);
    const late = setup({ sendAfter: new Date(Date.now() - DELIVERY_MAX_AGE_MS - 1_000) });
    await late.run();
    expect(late.steps).toEqual(['skip too_old']);
  });

  it.each([
    ['Telegram refused', () => Promise.resolve(REFUSED)],
    [
      'no connection was made',
      () =>
        Promise.reject(
          new HttpError('failed', Object.assign(new Error('dns'), { code: 'EAI_AGAIN' })),
        ),
    ],
  ])(
    'puts the row back and fails the job when %s, and gives up at the end',
    async (_name, answer) => {
      const { steps, run } = setup({ answer });
      for (const attempt of [0, 1, 2, 3]) {
        await expect(run(attempt)).rejects.toThrow('Telegram did not take the message');
      }
      expect(steps.filter((step) => step === 'put back')).toHaveLength(4);
      await expect(run(4)).resolves.toBe('gave_up');
      expect(steps.at(-1)).toBe('fail gave_up');
    },
  );

  it('does not try again after a timeout', async () => {
    const timeout = new HttpError('failed', new Error('timed out after 10 seconds'));
    const { steps, run } = setup({ answer: () => Promise.reject(timeout) });
    await expect(run()).resolves.toBe('unknown_outcome');
    expect(steps).toEqual([
      'compose',
      'turn 1',
      'claim 1',
      'began 1',
      'call',
      'fail unknown_outcome',
    ]);
  });

  it('does not try again after a server error of the Bot API, which may have sent it', async () => {
    const restart = { ok: false, error_code: 500, description: 'Internal Server Error: restart' };
    const { steps, run } = setup({ answer: () => Promise.resolve(restart) });
    await expect(run()).resolves.toBe('unknown_outcome');
    expect(steps.at(-1)).toBe('fail unknown_outcome');
  });

  it('a failed send logs neither the token nor the text', async () => {
    const url = `https://api.telegram.org/bot${TOKEN}/sendMessage ${TEXT}`;
    const refused = Object.assign(new Error(url), { code: 'ECONNREFUSED' });
    for (const cause of [refused, new Error(url)]) {
      for (const attempt of [0, 4]) {
        const { processor, run } = setup({
          answer: () => Promise.reject(new HttpError(url, cause)),
        });
        vi.spyOn(processor, 'worker', 'get').mockReturnValue({ name: 'telegram.send' } as never);
        // What BullMQ does with a failed job: the base class logs the message.
        await run(attempt).catch((error: unknown) => {
          processor.onFailed(undefined, error as Error);
        });
      }
    }
    expect(logged()).toContain(ID);
    expect(logged()).toContain('Telegram did not take the message');
    for (const secret of [TOKEN, TEXT, 'Secret plan']) expect(logged()).not.toContain(secret);
  });
});

describe('TelegramSendProcessor in quiet time (UL-358)', () => {
  const later = () => new Date(Date.now() + 60 * 60_000);

  it('a job that wakes inside a new "do not disturb" sleeps again without spending an attempt', async () => {
    const until = later();
    // Attempt 5 of 5 too: a hold must not eat the last one.
    for (const attempt of [0, 4]) {
      const { steps, moveToDelayed, recheck, run } = setup({ quiet: [quietUntil(until)] });
      // BullMQ counts an attempt for any other error.
      await expect(run(attempt)).rejects.toBeInstanceOf(DelayedError);
      expect(steps).toEqual(['hold', 'sleep', 'recheck']);
      expect(moveToDelayed).toHaveBeenCalledExactlyOnceWith(until.getTime(), 'lock');
      expect(recheck).toHaveBeenCalledExactlyOnceWith(ID, until, USER, quietUntil(until));
    }
  });

  it('holds instead of skipping: the reason may be gone by then', async () => {
    const { compose, run } = setup({
      quiet: [quietUntil(later())],
      message: { skip: 'not_linked' },
    });
    await expect(run()).rejects.toBeInstanceOf(DelayedError);
    expect(compose).not.toHaveBeenCalled();
  });

  it('"do not disturb" switched on before the claim keeps the message in', async () => {
    const on = quietUntil(later());
    const { deliveries, steps, run } = setup({ quiet: [ALWAYS, on], claimed: false });
    await expect(run()).rejects.toBeInstanceOf(DelayedError);
    // The claim is asked with the settings the run decided on.
    expect(deliveries.claim).toHaveBeenCalledExactlyOnceWith(ID, 1n, ALWAYS);
    expect(steps).toEqual(['compose', 'turn 1', 'claim 1', 'hold', 'sleep', 'recheck']);
  });

  it('the end of the working day while the text is composed keeps the message in', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-10T17:59:59.990Z') });
    try {
      const workHours = { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' };
      const { compose, steps, moveToDelayed, run } = setup({ quiet: [{ ...ALWAYS, workHours }] });
      compose.mockImplementationOnce(() => {
        vi.setSystemTime(new Date('2026-12-10T18:00:00.000Z'));
        return Promise.resolve({ chatId: 1n, text: TEXT });
      });
      await expect(run()).rejects.toBeInstanceOf(DelayedError);
      expect(steps).toEqual(['turn 1', 'hold', 'sleep', 'recheck']);
      expect(moveToDelayed.mock.calls[0]?.[0]).toBe(Date.parse('2026-12-11T09:00:00.000Z'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not sleep over a row that is no longer waiting', async () => {
    const { deliveries, moveToDelayed, run } = setup({ quiet: [quietUntil(later())] });
    deliveries.hold.mockResolvedValue(null);
    await expect(run()).resolves.toBe('done');
    expect(moveToDelayed).not.toHaveBeenCalled();
  });

  it('a failed second look is left to a job of its own, and does not fail the one that sleeps', async () => {
    const { recheck, rescheduleLater, run } = setup({ quiet: [quietUntil(later())] });
    recheck.mockRejectedValue(new Error('no database'));
    await expect(run()).rejects.toBeInstanceOf(DelayedError);
    expect(rescheduleLater).toHaveBeenCalledExactlyOnceWith(USER);
    // Nor does a Redis that did not take that job.
    rescheduleLater.mockRejectedValue(new Error('no redis'));
    await expect(run()).rejects.toBeInstanceOf(DelayedError);
    expect(logged()).toContain('no database');
    expect(logged()).toContain('no redis');
  });

  it('a refused message is held when the next try falls into quiet time', async () => {
    const until = later();
    const { steps, run } = setup({
      quiet: [ALWAYS, quietUntil(until)],
      answer: () => Promise.resolve(REFUSED),
    });
    await expect(run()).rejects.toThrow('Telegram did not take the message');
    await expect(run(1)).rejects.toBeInstanceOf(DelayedError);
    expect(steps).toEqual([
      'compose',
      'turn 1',
      'claim 1',
      'began 1',
      'call',
      'put back',
      'hold',
      'sleep',
      'recheck',
    ]);
  });
});

describe('TelegramSendProcessor and what Telegram answers (UL-357)', () => {
  it('a 429 puts the row back, then stops all workers for retry_after, and spends no attempt', async () => {
    // The last attempt too: a flood is not a reason to give up.
    for (const attempt of [0, 4]) {
      const { steps, moveToDelayed, run } = setup({ answer: () => Promise.resolve(flood(37)) });
      // BullMQ puts a job that throws this back among the waiting ones and counts nothing.
      await expect(run(attempt)).rejects.toBeInstanceOf(RateLimitError);
      expect(steps).toEqual([
        'compose',
        'turn 1',
        'claim 1',
        'began 1',
        'call',
        'put back',
        'pause 37000',
      ]);
      expect(moveToDelayed).not.toHaveBeenCalled();
    }
  });

  it('stops the others also when the row could not be put back', async () => {
    const { deliveries, pace, run } = setup({ answer: () => Promise.resolve(flood(5)) });
    deliveries.putBack.mockRejectedValue(new Error('no database'));
    await expect(run()).rejects.toThrow('no database');
    expect(pace.pause).toHaveBeenCalledExactlyOnceWith(5_000);
  });

  it('makes no claim and no call while the bot is paused', async () => {
    const { steps, run } = setup({ turns: [{ kind: 'paused' }] });
    await expect(run(4)).rejects.toBeInstanceOf(RateLimitError);
    expect(steps).toEqual(['compose', 'turn 1']);
  });

  it('waits for its place in the chat asleep, without a claim or an attempt', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-10T10:00:00.000Z') });
    try {
      const sendAfter = new Date(Date.now() - 60_000);
      const { deliveries, steps, moveToDelayed, run } = setup({
        turns: [{ kind: 'busy', ms: 700 }],
        ahead: 3,
        sendAfter,
      });
      await expect(run(4)).rejects.toBeInstanceOf(DelayedError);
      expect(steps).toEqual(['compose', 'turn 1', 'sleep']);
      expect(moveToDelayed).toHaveBeenCalledExactlyOnceWith(
        Date.now() + 700 + 3 * HELD_SPACING_MS,
        'lock',
      );
      expect(deliveries.countAhead).toHaveBeenCalledExactlyOnceWith(
        ID,
        USER,
        sendAfter,
        new Date(),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('a run that starts over keeps the turn it took, but not for another chat', async () => {
    const { compose, steps, run } = setup({ claimed: false });
    compose
      .mockResolvedValueOnce({ chatId: 1n, text: TEXT })
      .mockResolvedValueOnce({ chatId: 1n, text: TEXT })
      .mockResolvedValueOnce({ chatId: 2n, text: TEXT })
      .mockResolvedValueOnce({ skip: 'read' });
    await run();
    expect(steps).toEqual(['turn 1', 'claim 1', 'claim 1', 'turn 2', 'claim 2', 'skip read']);
  });

  it('quiet time that begins while it waits for a turn keeps the message in', async () => {
    const { steps, run } = setup({
      quiet: [ALWAYS, quietUntil(new Date(Date.now() + 60 * 60_000))],
      turns: [{ kind: 'paused' }],
    });
    await expect(run()).rejects.toBeInstanceOf(RateLimitError);
    await expect(run()).rejects.toBeInstanceOf(DelayedError);
    expect(steps).toEqual(['compose', 'turn 1', 'hold', 'sleep', 'recheck']);
  });

  it.each([
    BLOCKED,
    { ok: false, error_code: 403, description: 'Forbidden: user is deactivated' },
    { ok: false, error_code: 400, description: 'Bad Request: chat not found' },
  ])('unlinks a chat that is closed to the bot and ends: $description', async (answer) => {
    const before = new Date();
    const { steps, unlinkChat, run } = setup({ answer: () => Promise.resolve(answer) });
    await expect(run()).resolves.toBe('skipped');
    expect(steps).toEqual(['compose', 'turn 1', 'claim 1', 'began 1', 'call', 'unlink', 'blocked']);
    const [chatId, linkedBefore] = unlinkChat.mock.calls[0]!;
    expect(chatId).toBe(1n);
    expect(linkedBefore!.getTime()).toBeGreaterThanOrEqual(before.getTime());
  });

  it('keeps a link made after the send began', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const began = new Date();
      const { unlinkChat, run } = setup({
        answer: () => {
          vi.setSystemTime(began.getTime() + 9_000);
          return Promise.resolve(BLOCKED);
        },
      });
      await run();
      expect(unlinkChat).toHaveBeenCalledExactlyOnceWith(1n, began);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not repeat a message Telegram will never take, and keeps the link', async () => {
    const answer = { ok: false, error_code: 400, description: 'Bad Request: message is too long' };
    const { steps, run } = setup({ answer: () => Promise.resolve(answer) });
    await expect(run()).resolves.toBe('rejected');
    expect(steps).toEqual(['compose', 'turn 1', 'claim 1', 'began 1', 'call', 'rejected']);
    expect(logged()).toContain('message is too long');
  });

  it('a wrong token of the bot unlinks nobody', async () => {
    const { unlinkChat, run } = setup({ answer: () => Promise.resolve(REFUSED) });
    await expect(run()).rejects.toThrow('Telegram did not take the message');
    await expect(run(4)).resolves.toBe('gave_up');
    expect(unlinkChat).not.toHaveBeenCalled();
  });

  it.each([flood(5), BLOCKED, { ok: false, error_code: 400, description: 'Bad Request' }, REFUSED])(
    'logs neither the token, the text nor the chat after $error_code',
    async (answer) => {
      const chatId = 777_000_357n;
      const { run } = setup({
        answer: () => Promise.resolve(answer),
        message: { chatId, text: TEXT },
      });
      const error = await run(4).catch((thrown: unknown) => String(thrown));
      expect(logged()).toContain(ID);
      for (const secret of [TOKEN, TEXT, 'Secret plan', String(chatId)]) {
        expect(logged()).not.toContain(secret);
        expect(error).not.toContain(secret);
      }
    },
  );
});
