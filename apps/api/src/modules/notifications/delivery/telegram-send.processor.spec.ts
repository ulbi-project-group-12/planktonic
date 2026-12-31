// The states of one delivery (UL-356), with fakes: what a run does in each, and after each answer. The
// same on a real database and queue is test/integration/telegram-delivery.int-spec.ts.
import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { HttpError } from 'grammy';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TelegramSender } from '../../telegram/telegram-sender.js';
import { DELIVERY_MAX_AGE_MS, type TelegramSendJob, telegramJobOptions } from './delivery.js';
import type { NotificationDeliveryRepository } from './notification-delivery.repository.js';
import type { TelegramMessage, TelegramMessageService } from './telegram-message.service.js';
import { TelegramSendProcessor, type TelegramSendResult } from './telegram-send.processor.js';

const ID = '0193b3a0-7c1e-7000-8000-000000000030';
const TOKEN = `737373:${'unit-fake-telegram-token'.padEnd(35, 'w')}`;
const TEXT = 'Ann assigned you WEB-1: Secret plan';
const SENT = { ok: true, result: {} };
const REFUSED = { ok: false, error_code: 429, description: 'Too Many Requests: retry after 5' };

type State = NonNullable<Awaited<ReturnType<NotificationDeliveryRepository['find']>>>['state'];

function setup({
  state = 'PENDING',
  message = { chatId: 1n, text: TEXT },
  claimed = true,
  sendAfter = new Date(),
  answer = () => Promise.resolve(SENT),
  token = TOKEN,
}: {
  state?: State | null;
  message?: TelegramMessage;
  claimed?: boolean;
  sendAfter?: Date;
  answer?: () => Promise<unknown>;
  token?: string;
} = {}) {
  const steps: string[] = [];
  const step = <T>(name: string, result: T) =>
    vi.fn((_id: string, reason?: string) => {
      steps.push(reason === undefined ? name : `${name} ${reason}`);
      return Promise.resolve(result);
    });
  const deliveries = {
    find: vi.fn().mockResolvedValue(state === null ? null : { state, sendAfter }),
    claim: vi.fn((_id: string, chatId: bigint) => {
      steps.push(`claim ${String(chatId)}`);
      return Promise.resolve(claimed);
    }),
    skip: step('skip', undefined),
    sent: step('sent', undefined),
    putBack: step('put back', undefined),
    fail: step('fail', true),
  };
  const compose = step('compose', message);
  const sender = new TelegramSender({ get: () => token } as never);
  sender.api?.config.use(() => {
    steps.push('call');
    return answer() as never;
  });
  const processor = new TelegramSendProcessor(
    deliveries as unknown as NotificationDeliveryRepository,
    { compose } as unknown as TelegramMessageService,
    sender,
  );
  const job = (attemptsMade = 0) =>
    ({
      id: `tg-${ID}`,
      data: { notificationId: ID },
      attemptsMade,
      opts: telegramJobOptions(ID),
    }) as unknown as Job<TelegramSendJob, TelegramSendResult>;
  return {
    steps,
    compose,
    processor,
    run: (attemptsMade?: number) => processor.process(job(attemptsMade)),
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
    expect(steps).toEqual(['compose', 'claim 1', 'call', 'sent']);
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
    const { steps, run } = setup({ claimed: false });
    await expect(run()).resolves.toBe('done');
    expect(steps).toEqual(['compose', 'claim 1', 'compose']);
  });

  it('skips what changed between the text and the claim', async () => {
    const { compose, steps, run } = setup({ claimed: false });
    compose
      .mockResolvedValueOnce({ chatId: 1n, text: TEXT })
      .mockResolvedValueOnce({ skip: 'read' });
    await expect(run()).resolves.toBe('skipped');
    expect(steps).toEqual(['claim 1', 'skip read']);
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

  it('puts the row back and fails the job when Telegram refused, and gives up at the end', async () => {
    const { steps, run } = setup({ answer: () => Promise.resolve(REFUSED) });
    for (const attempt of [0, 1, 2, 3]) {
      await expect(run(attempt)).rejects.toThrow('Telegram did not take the message');
    }
    expect(steps.filter((step) => step === 'put back')).toHaveLength(4);
    await expect(run(4)).resolves.toBe('gave_up');
    expect(steps.at(-1)).toBe('fail gave_up');
  });

  it('does not try again after a timeout', async () => {
    const timeout = new HttpError('failed', new Error('timed out after 10 seconds'));
    const { steps, run } = setup({ answer: () => Promise.reject(timeout) });
    await expect(run()).resolves.toBe('unknown_outcome');
    expect(steps).toEqual(['compose', 'claim 1', 'call', 'fail unknown_outcome']);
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
