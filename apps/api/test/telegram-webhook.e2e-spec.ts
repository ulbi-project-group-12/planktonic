// UL-353 done criteria as a test, on the whole AppModule with Telegram faked: a webhook call
// without the right secret header is refused before the bot sees it, `/start` gets a greeting,
// and neither the bot token nor the webhook secret ever reaches the log.
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { HttpError, type Transformer } from 'grammy';
import { Logger as PinoAppLogger } from 'nestjs-pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Test-only values in the shape BotFather and `openssl rand -hex 32` produce; no real bot.
const { BOT_TOKEN, WEBHOOK_SECRET } = vi.hoisted(() => {
  const values = {
    BOT_TOKEN: `424242:${'e2e-fake-telegram-token'.padEnd(35, 'x')}`,
    WEBHOOK_SECRET: 'e2e-fake-telegram-webhook-secret-0123456789abcdef',
  };
  process.env.TELEGRAM_BOT_TOKEN = values.BOT_TOKEN;
  process.env.TELEGRAM_WEBHOOK_SECRET = values.WEBHOOK_SECRET;
  // Real log output, captured below, so the leak check reads what production would write.
  process.env.API_LOG_LEVEL = 'debug';
  return values;
});

import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { TelegramBotService } from '../src/modules/telegram/telegram-bot.service.js';

interface ApiCall {
  method: string;
  payload: Record<string, unknown>;
}

let app: INestApplication;
let baseUrl: string;
const calls: ApiCall[] = [];
let failSendMessage = false;
let getMeCalls = 0;
const originalWrite = process.stdout.write;
const written: string[] = [];

// Stands in for api.telegram.org: every Bot API call grammY makes goes through it, getMe included.
const fakeTelegram: Transformer = (_previous, method, payload) => {
  calls.push({ method, payload: payload });
  if (method === 'getMe') {
    getMeCalls += 1;
    return Promise.resolve({
      ok: true,
      result: {
        id: 424242,
        is_bot: true,
        first_name: 'Test',
        username: 'test_product_bot',
        can_join_groups: true,
        can_read_all_group_messages: false,
        supports_inline_queries: false,
        can_connect_to_business: false,
        has_main_web_app: false,
      },
    } as never);
  }
  if (method === 'sendMessage' && failSendMessage) {
    // What a network failure would look like with the token in the URL.
    // A network failure as grammY reports it: the cause carries the URL with the token.
    const cause = new Error(
      `request to https://api.telegram.org/bot${BOT_TOKEN}/sendMessage failed`,
    );
    return Promise.reject(new HttpError(`Network request for 'sendMessage' failed!`, cause));
  }
  return Promise.resolve({ ok: true, result: true } as never);
};

beforeAll(async () => {
  process.stdout.write = (chunk: unknown) => {
    written.push(String(chunk));
    return true;
  };
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = configureApp(moduleRef.createNestApplication({ bufferLogs: true }));
  // As main.ts: Nest's own loggers write through pino, so the leak check sees every line.
  app.useLogger(app.get(PinoAppLogger));
  app.get(TelegramBotService).bot?.api.config.use(fakeTelegram);
  await app.listen(0, '127.0.0.1');
  baseUrl = await app.getUrl();
});

afterAll(async () => {
  await app.close();
  process.stdout.write = originalWrite;
});

beforeEach(() => {
  calls.length = 0;
  failSendMessage = false;
});

function startUpdate(text = '/start', languageCode = 'ru') {
  return {
    update_id: 1001,
    message: {
      message_id: 7,
      date: 1_765_000_000,
      chat: { id: 555, type: 'private', first_name: 'Ann' },
      from: { id: 555, is_bot: false, first_name: 'Ann', language_code: languageCode },
      text,
      entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0]?.length ?? 0 }],
    },
  };
}

function post(body: unknown, secret?: string): Promise<Response> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (secret !== undefined) headers['X-Telegram-Bot-Api-Secret-Token'] = secret;
  return fetch(`${baseUrl}/api/telegram/webhook`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

describe('POST /api/telegram/webhook', () => {
  it.each([
    ['no secret header', undefined],
    ['an empty secret', ''],
    ['a wrong secret', 'wrong-secret-0123456789abcdef0123456789'],
    ['the secret with one character more', `${WEBHOOK_SECRET}0`],
    ['a prefix of the secret', WEBHOOK_SECRET.slice(0, -1)],
  ])('refuses %s with 401 before the bot does anything', async (_name, secret) => {
    const response = await post(startUpdate(), secret);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: 'auth.unauthorized' });
    expect(calls).toEqual([]);
  });

  it('refuses a forged call before its body is validated', async () => {
    expect((await post({ not: 'an update' }, 'wrong')).status).toBe(401);
  });

  it('replies to /start in a private chat with a short greeting, in Russian for ru', async () => {
    const response = await post(startUpdate(), WEBHOOK_SECRET);
    expect(response.status).toBe(200);
    const sent = calls.filter((call) => call.method === 'sendMessage');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.payload).toMatchObject({ chat_id: 555 });
    expect(String(sent[0]?.payload.text)).toMatch(/^Привет! Это бот /);
  });

  it('greets in English for any other language', async () => {
    await post(startUpdate('/start', 'en'), WEBHOOK_SECRET);
    const sent = calls.find((call) => call.method === 'sendMessage');
    expect(String(sent?.payload.text)).toMatch(/^Hi! This is the .+ bot\./);
  });

  it('fetches the bot profile once per replica, not per update', async () => {
    await post(startUpdate(), WEBHOOK_SECRET);
    await post(startUpdate(), WEBHOOK_SECRET);
    expect(getMeCalls).toBe(1);
  });

  it('answers a malformed link token with the "expired or used" text and never echoes it', async () => {
    // Not 43 base64url characters, so it is refused before the database (none runs here).
    await post(startUpdate('/start link-token-abc'), WEBHOOK_SECRET);
    const sent = calls.find((call) => call.method === 'sendMessage');
    expect(String(sent?.payload.text)).toMatch(/^Ссылка устарела или уже использована/);
    expect(String(sent?.payload.text)).not.toContain('link-token-abc');
  });

  it('answers 200 and stays silent for anything that is not /start', async () => {
    const response = await post(startUpdate('hello'), WEBHOOK_SECRET);
    expect(response.status).toBe(200);
    expect(calls.filter((call) => call.method === 'sendMessage')).toEqual([]);
  });

  it('ignores /start in a group', async () => {
    const update = startUpdate();
    update.message.chat = { id: -100, type: 'group', first_name: 'Team' };
    expect((await post(update, WEBHOOK_SECRET)).status).toBe(200);
    expect(calls.filter((call) => call.method === 'sendMessage')).toEqual([]);
  });

  it('still answers 200 when the reply fails, so Telegram does not re-send the update', async () => {
    failSendMessage = true;
    expect((await post(startUpdate(), WEBHOOK_SECRET)).status).toBe(200);
    expect(written.join('')).toContain('Telegram update failed');
  });

  it('drops a body that is not an update with 200, so Telegram does not retry it', async () => {
    const response = await post({ message: {} }, WEBHOOK_SECRET);
    expect(response.status).toBe(200);
    expect(calls).toEqual([]);
  });

  it('never writes the bot token or the webhook secret to the log', () => {
    const log = written.join('');
    expect(log).toContain('/api/telegram/webhook');
    expect(log).not.toContain(BOT_TOKEN);
    expect(log).not.toContain(BOT_TOKEN.split(':')[1]);
    expect(log).not.toContain(WEBHOOK_SECRET);
  });
});
