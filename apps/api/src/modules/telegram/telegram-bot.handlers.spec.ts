// The bot's command handlers (UL-353, UL-354, UL-355) with the real grammY bot, Telegram faked by
// an API transformer and the link service faked: no database, no network.
import type { ConfigService } from '@nestjs/config';
import { GrammyError, type Transformer } from 'grammy';
import type { Update } from 'grammy/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../core/config/env.js';
import { TelegramBotService } from './telegram-bot.service.js';
import type { TelegramLinkService } from './telegram-link.service.js';

const CHAT = 4242;

const links = {
  redeem: vi.fn<TelegramLinkService['redeem']>(),
  unlinkChat: vi.fn<TelegramLinkService['unlinkChat']>(),
};
const sent: { chatId: unknown; text: string }[] = [];
let failSend: Error | undefined;

const fakeTelegram: Transformer = (_previous, method, payload) => {
  if (method === 'getMe') {
    return Promise.resolve({
      ok: true,
      result: {
        id: 1,
        is_bot: true,
        first_name: 'Test',
        username: 'test_handlers_bot',
        can_join_groups: true,
        can_read_all_group_messages: false,
        supports_inline_queries: false,
        can_connect_to_business: false,
        has_main_web_app: false,
      },
    } as never);
  }
  if (method === 'sendMessage') {
    if (failSend) return Promise.reject(failSend);
    const message = payload as { chat_id: unknown; text: string };
    sent.push({ chatId: message.chat_id, text: message.text });
  }
  return Promise.resolve({ ok: true, result: true } as never);
};

function service(): TelegramBotService {
  const env: Partial<Env> = {
    TELEGRAM_BOT_TOKEN: `1:${'handlers-spec-fake-token'.padEnd(35, 'w')}`,
    PRODUCT_NAME: 'Acme',
  };
  const config = { get: (key: keyof Env) => env[key] } as unknown as ConfigService<Env, true>;
  const bot = new TelegramBotService(config, links as unknown as TelegramLinkService);
  bot.bot?.api.config.use(fakeTelegram);
  return bot;
}

let updateId = 1;

function command(text: string, chatType: 'private' | 'group' = 'private'): Update {
  return {
    update_id: updateId++,
    message: {
      message_id: updateId,
      date: 1_765_000_000,
      chat:
        chatType === 'private'
          ? { id: CHAT, type: 'private', first_name: 'Ann' }
          : { id: -100, type: 'group', title: 'Team' },
      from: { id: CHAT, is_bot: false, first_name: 'Ann', language_code: 'en' },
      text,
      entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0]?.length ?? 0 }],
    },
  };
}

function blocked(status: 'kicked' | 'member', date = 1_765_000_000): Update {
  return {
    update_id: updateId++,
    my_chat_member: {
      chat: { id: CHAT, type: 'private', first_name: 'Ann' },
      from: { id: CHAT, is_bot: false, first_name: 'Ann' },
      date,
      old_chat_member:
        status === 'kicked'
          ? { status: 'member', user: { id: 1, is_bot: true, first_name: 'Test' } }
          : { status: 'kicked', until_date: 0, user: { id: 1, is_bot: true, first_name: 'Test' } },
      new_chat_member:
        status === 'kicked'
          ? { status: 'kicked', until_date: 0, user: { id: 1, is_bot: true, first_name: 'Test' } }
          : { status: 'member', user: { id: 1, is_bot: true, first_name: 'Test' } },
    },
  };
}

beforeEach(() => {
  sent.length = 0;
  failSend = undefined;
  links.redeem.mockReset().mockResolvedValue({ kind: 'linked', account: 'a***@example.com' });
  links.unlinkChat.mockReset().mockResolvedValue(true);
});

describe('/start', () => {
  it('greets without a token and never asks to link', async () => {
    await service().handleUpdate(command('/start'));
    expect(sent).toEqual([
      { chatId: CHAT, text: expect.stringMatching(/^Hi! This is the Acme bot/) as string },
    ]);
    expect(links.redeem).not.toHaveBeenCalled();
  });

  it('links with a token and confirms', async () => {
    const token = 'T'.repeat(43);
    await service().handleUpdate(command(`/start ${token}`));
    expect(links.redeem).toHaveBeenCalledWith(token, CHAT);
    expect(sent[0]?.text).toBe(
      'Done: Telegram is linked to the Acme account a***@example.com. Notifications will arrive here.',
    );
  });

  it.each([
    ['taken', /^This Telegram is already linked to another Acme account/],
    ['already_linked', /^This Telegram is already linked to a Acme account/],
  ] as const)('answers the %s outcome with its own text', async (kind, text) => {
    links.redeem.mockResolvedValue({ kind });
    await service().handleUpdate(command(`/start ${'T'.repeat(43)}`));
    expect(sent[0]?.text).toMatch(text);
  });

  it('answers a refused token with one text that does not echo it', async () => {
    links.redeem.mockResolvedValue({ kind: 'invalid' });
    await service().handleUpdate(command('/start some-used-token'));
    expect(sent[0]?.text).toMatch(/^This link has expired or was already used/);
    expect(sent[0]?.text).not.toContain('some-used-token');
  });
});

describe('/stop', () => {
  it('unlinks the chat and confirms', async () => {
    await service().handleUpdate(command('/stop'));
    expect(links.unlinkChat).toHaveBeenCalledWith(CHAT);
    expect(sent[0]?.text).toMatch(/^Telegram is unlinked from Acme/);
  });

  it('answers a chat that was never linked the same way, without an error', async () => {
    links.unlinkChat.mockResolvedValue(false);
    await service().handleUpdate(command('/stop'));
    expect(sent[0]?.text).toMatch(/^Telegram is unlinked from Acme/);
  });

  it('ignores /stop in a group', async () => {
    await service().handleUpdate(command('/stop', 'group'));
    expect(links.unlinkChat).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });
});

describe('blocking the bot', () => {
  it('unlinks the chat when the user blocks the bot', async () => {
    await service().handleUpdate(blocked('kicked', 1_765_000_000));
    // Only links made before the block: a late update must not undo a newer link.
    expect(links.unlinkChat).toHaveBeenCalledWith(CHAT, new Date(1_765_000_000_000));
    expect(sent).toEqual([]);
  });

  it('keeps the link when the user unblocks the bot (kicked → member)', async () => {
    await service().handleUpdate(blocked('member'));
    expect(links.unlinkChat).not.toHaveBeenCalled();
  });
});

describe('confirmUnlinked', () => {
  it('confirms in the chat, in the user language', async () => {
    await service().confirmUnlinked(BigInt(CHAT), 'ru');
    expect(sent).toEqual([
      { chatId: String(CHAT), text: expect.stringMatching(/^Telegram отвязан от Acme/) as string },
    ]);
  });

  it('swallows a 403 from a user who blocked the bot', async () => {
    failSend = new GrammyError(
      "Call to 'sendMessage' failed!",
      { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' },
      'sendMessage',
      {},
    );
    await expect(service().confirmUnlinked(BigInt(CHAT), null)).resolves.toBeUndefined();
    expect(sent).toEqual([]);
  });
});
