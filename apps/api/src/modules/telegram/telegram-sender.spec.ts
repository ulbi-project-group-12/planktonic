import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Api, GrammyError, HttpError } from 'grammy';
import { describe, expect, it } from 'vitest';
import { NO_TELEGRAM } from '../../../test/no-telegram.setup.js';
import { TelegramSender } from './telegram-sender.js';

// A test-only value in BotFather's shape; no real bot.
const TOKEN = `626262:${'unit-fake-telegram-token'.padEnd(35, 'z')}`;
const TEXT = 'Ann mentioned you in #plans';
// Above 2^53: a chat id that went through a number would change.
const CHAT = 9_007_199_254_740_993n;

const config = (token: string | undefined) => ({ get: () => token }) as never;

/** A sender whose Telegram answers with `answer`, and what it was asked. */
function setup(answer: () => Promise<unknown>) {
  const calls: { method: string; payload: unknown }[] = [];
  const sender = new TelegramSender(config(TOKEN));
  sender.api!.config.use((_previous, method, payload) => {
    calls.push({ method, payload });
    return answer() as never;
  });
  return { calls, send: () => sender.send(CHAT, TEXT) };
}

/** The error grammY really makes of a call to `apiRoot`. */
async function failureOf(apiRoot: string, timeoutSeconds = 5): Promise<unknown> {
  const api = new Api(TOKEN, { apiRoot, timeoutSeconds });
  return api.sendMessage(1, TEXT).then(
    () => expect.unreachable('the call must fail'),
    (error: unknown) => error,
  );
}

/** A server on this machine that handles every request with `handle`. */
async function withServer<T>(
  handle: Parameters<typeof createServer>[1],
  run: (url: string) => Promise<T>,
): Promise<T> {
  const server = createServer(handle as never);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await run(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

describe('TelegramSender (UL-356)', () => {
  it('sends plain text to the exact chat, without a preview of the link', async () => {
    const { calls, send } = setup(() => Promise.resolve({ ok: true, result: {} }));
    await expect(send()).resolves.toEqual({ kind: 'sent' });
    expect(calls).toEqual([
      {
        method: 'sendMessage',
        payload: {
          chat_id: '9007199254740993',
          text: TEXT,
          link_preview_options: { is_disabled: true },
        },
      },
    ]);
  });

  it('is off without a token', async () => {
    const sender = new TelegramSender(config(undefined));
    expect(sender.enabled).toBe(false);
    await expect(sender.send(1n, TEXT)).resolves.toMatchObject({ kind: 'refused' });
  });

  it('knows that a refused message was not delivered', async () => {
    const { send } = setup(() =>
      Promise.resolve({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked' }),
    );
    await expect(send()).resolves.toEqual({
      kind: 'gone',
      reason: expect.stringContaining('403') as string,
    });
  });

  it.each([
    [{ retry_after: 37 }, 37_000],
    [{ retry_after: 3_600 }, 3_600_000],
    // No longer than an hour at a time: the next call learns the rest.
    [{ retry_after: 86_400 }, 3_600_000],
    // Telegram always names one; without it, or with one that is no wait, a short pause.
    [{ retry_after: 0 }, 5_000],
    [undefined, 5_000],
  ])('a 429 with %o is a pause of %i ms', async (parameters, ms) => {
    const { send } = setup(() =>
      Promise.resolve({ ok: false, error_code: 429, description: 'Too Many Requests', parameters }),
    );
    await expect(send()).resolves.toMatchObject({ kind: 'paused', ms });
  });

  it.each([
    [400, 'Bad Request: message is too long', 'rejected'],
    [400, 'Bad Request: chat not found', 'gone'],
    [401, 'Unauthorized', 'refused'],
    [403, 'Forbidden: user is deactivated', 'gone'],
    [404, 'Not Found', 'refused'],
    [500, 'Internal Server Error', 'unknown'],
    [502, 'Bad Gateway', 'unknown'],
  ])('takes the answer %i %s as %s', async (error_code, description, kind) => {
    const { send } = setup(() => Promise.resolve({ ok: false, error_code, description }));
    await expect(send()).resolves.toMatchObject({ kind });
  });

  it('knows that nothing was sent when no connection was made', async () => {
    const real = await failureOf('http://127.0.0.1:1');
    expect(real).toBeInstanceOf(HttpError);
    await expect(setup(() => Promise.reject(real as Error)).send()).resolves.toMatchObject({
      kind: 'refused',
    });
    for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH']) {
      const error = new HttpError('failed', Object.assign(new Error('dns'), { code }));
      await expect(setup(() => Promise.reject(error)).send()).resolves.toMatchObject({
        kind: 'refused',
      });
    }
  });

  it('does not know after a timeout, a cut connection or an answer that is no JSON', async () => {
    const failures = [
      await withServer(
        () => undefined,
        (url) => failureOf(url, 0.1),
      ),
      await withServer((request) => request.socket.destroy(), failureOf),
      await withServer((_request, response) => response.end('<html>'), failureOf),
      new Error('anything else'),
    ];
    for (const failure of failures) {
      await expect(setup(() => Promise.reject(failure as Error)).send()).resolves.toMatchObject({
        kind: 'unknown',
      });
    }
  });

  it('gives no token, text or chat away in its reason', async () => {
    const url = `https://api.telegram.org/bot${TOKEN}/sendMessage`;
    const errors = [
      new HttpError(`request to ${url} failed`, new Error(`request to ${url} failed`)),
      new GrammyError(
        TEXT,
        { ok: false, error_code: 400, description: 'Bad Request: chat not found' },
        'sendMessage',
        { chat_id: CHAT.toString(), text: TEXT },
      ),
      new Error(`${TEXT} ${url}`),
    ];
    for (const error of errors) {
      const outcome = JSON.stringify(await setup(() => Promise.reject(error)).send());
      for (const secret of [TOKEN, TEXT, CHAT.toString()]) expect(outcome).not.toContain(secret);
    }
  });

  it('cannot reach the real Telegram from a test', async () => {
    const error = await failureOf('https://api.telegram.org');
    expect((error as HttpError).error).toMatchObject({ message: NO_TELEGRAM });
  });
});
