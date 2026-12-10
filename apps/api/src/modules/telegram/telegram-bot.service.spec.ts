import { BotError, GrammyError, HttpError } from 'grammy';
import { describe, expect, it } from 'vitest';
import { describeTelegramError } from './telegram-bot.service.js';
import { startGreeting } from './telegram-greeting.js';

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
