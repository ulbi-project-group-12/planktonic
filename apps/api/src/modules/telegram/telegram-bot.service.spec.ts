import type { ConfigService } from '@nestjs/config';
import { BotError, GrammyError, HttpError, type Transformer } from 'grammy';
import type { Update } from 'grammy/types';
import { describe, expect, it } from 'vitest';
import type { Env } from '../../core/config/env.js';
import { describeTelegramError, TelegramBotService } from './telegram-bot.service.js';
import { startGreeting } from './telegram-greeting.js';
import type { TelegramLinkService } from './telegram-link.service.js';

const TOKEN = `777:${'unit-fake-telegram-token'.padEnd(35, 'y')}`;

describe('describeTelegramError', () => {
  it('keeps the method and Telegram error of an API error', () => {
    const error = new GrammyError(
      "Call to 'sendMessage' failed!",
      { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' },
      'sendMessage',
      { chat_id: 1, text: 'private text' },
    );
    expect(describeTelegramError(error)).toEqual({
      kind: 'api',
      method: 'sendMessage',
      errorCode: 403,
      description: 'Forbidden: bot was blocked by the user',
    });
  });

  it('drops everything from a network error, whose cause carries the URL with the token', () => {
    const cause = new Error(`request to https://api.telegram.org/bot${TOKEN}/getMe failed`);
    const described = JSON.stringify(
      describeTelegramError(new HttpError(`Network request failed: ${cause.message}`, cause)),
    );
    expect(described).toBe('{"kind":"network"}');
  });

  it('unwraps a BotError and names only the class of a handler error', () => {
    const described = describeTelegramError(
      new BotError(new TypeError(`boom ${TOKEN}`), {} as never),
    );
    expect(described).toEqual({ kind: 'handler', name: 'TypeError' });
  });
});

describe('startGreeting', () => {
  it.each(['ru', 'RU', 'ru-RU'])('greets in Russian for %s', (code) => {
    expect(startGreeting('Acme', code)).toMatch(/^Привет! Это бот Acme\./);
  });

  it.each([undefined, 'en', 'uk', 'de'])('greets in English for %s', (code) => {
    expect(startGreeting('Acme', code)).toMatch(/^Hi! This is the Acme bot\./);
  });

  it('stays one short message', () => {
    expect(startGreeting('Acme', 'ru').length).toBeLessThan(300);
  });
});

describe('TelegramBotService initialization', () => {
  const update = {
    update_id: 1,
    message: {
      message_id: 1,
      date: 1_765_000_000,
      chat: { id: 9, type: 'private', first_name: 'Ann' },
      from: { id: 9, is_bot: false, first_name: 'Ann' },
      text: '/start',
      entities: [{ type: 'bot_command', offset: 0, length: 6 }],
    },
  } as Update;

  it('does not hang or stick when getMe fails: the next update fetches it again', async () => {
    const env: Partial<Env> = { TELEGRAM_BOT_TOKEN: TOKEN, PRODUCT_NAME: 'Acme' };
    const config = { get: (key: keyof Env) => env[key] } as unknown as ConfigService<Env, true>;
    const service = new TelegramBotService(config, {} as TelegramLinkService);
    let getMeCalls = 0;
    const sent: string[] = [];
    const fake: Transformer = (_previous, method, payload) => {
      if (method === 'getMe') {
        getMeCalls += 1;
        if (getMeCalls === 1) {
          return Promise.reject(new HttpError('Network request failed', new Error('offline')));
        }
        return Promise.resolve({
          ok: true,
          result: {
            id: 777,
            is_bot: true,
            first_name: 'Test',
            username: 'test_init_bot',
            can_join_groups: true,
            can_read_all_group_messages: false,
            supports_inline_queries: false,
            can_connect_to_business: false,
            has_main_web_app: false,
          },
        } as never);
      }
      sent.push((payload as { text: string }).text);
      return Promise.resolve({ ok: true, result: true } as never);
    };
    service.bot?.api.config.use(fake);

    // A single attempt, not grammY's endless init retries: the first update is dropped quickly.
    await service.handleUpdate(update);
    expect(getMeCalls).toBe(1);
    expect(sent).toEqual([]);

    await service.handleUpdate({ ...update, update_id: 2 });
    expect(getMeCalls).toBe(2);
    expect(sent).toHaveLength(1);
  });
});
