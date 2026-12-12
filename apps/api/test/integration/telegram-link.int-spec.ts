// Telegram linking (UL-354) on the whole app with PostgreSQL and Telegram faked: the settings
// endpoints issue a one-time t.me link, `/start <token>` through the webhook links the chat, and
// an expired, reused, replaced or another user's token links nothing.
import { createHash } from 'node:crypto';
import { TelegramLinkStartResponseSchema, TelegramLinkStatusSchema } from '@app/contracts';
import type { Transformer } from 'grammy';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TelegramBotService } from '../../src/modules/telegram/telegram-bot.service.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';
import { waitFor } from './support/wait.js';

// Test-only values in BotFather's and `openssl rand -hex 32`'s shape; no real bot.
const { WEBHOOK_SECRET } = vi.hoisted(() => {
  const values = { WEBHOOK_SECRET: 'int-fake-telegram-webhook-secret-0123456789abcdef' };
  process.env.TELEGRAM_BOT_TOKEN = `515151:${'int-fake-telegram-token'.padEnd(35, 'q')}`;
  process.env.TELEGRAM_WEBHOOK_SECRET = values.WEBHOOK_SECRET;
  return values;
});

const BOT_USERNAME = 'test_link_bot';
const stand = useStand({ instances: ['test-api-1'], realtime: false });
const sent: { chatId: unknown; text: string }[] = [];

const fakeTelegram: Transformer = (_previous, method, payload) => {
  if (method === 'getMe') {
    return Promise.resolve({
      ok: true,
      result: {
        id: 515151,
        is_bot: true,
        first_name: 'Test',
        username: BOT_USERNAME,
        can_join_groups: true,
        can_read_all_group_messages: false,
        supports_inline_queries: false,
        can_connect_to_business: false,
        has_main_web_app: false,
      },
    } as never);
  }
  if (method === 'sendMessage') {
    const message = payload as { chat_id: unknown; text: string };
    sent.push({ chatId: message.chat_id, text: message.text });
  }
  return Promise.resolve({ ok: true, result: true } as never);
};

beforeAll(() => {
  const bot = stand.apps[0]!.get(TelegramBotService).bot;
  // The hoisted env must have reached ConfigModule; otherwise every test below would be vacuous.
  if (!bot) throw new Error('TELEGRAM_* did not reach the app: no bot');
  bot.api.config.use(fakeTelegram);
});

beforeEach(() => {
  sent.length = 0;
});

async function url(path: string): Promise<string> {
  return `${await stand.apps[0]!.getUrl()}${path}`;
}

async function startLink(userId = DEFAULT_AUTHOR_ID) {
  const response = await fetch(await url('/api/users/me/telegram/link'), {
    method: 'POST',
    headers: { authorization: await authorization(stand.apps[0]!, userId) },
  });
  expect(response.status).toBe(200);
  const body = TelegramLinkStartResponseSchema.parse(await response.json());
  const link = new URL(body.url);
  expect(`${link.origin}${link.pathname}`).toBe(`https://t.me/${BOT_USERNAME}`);
  return { ...body, token: link.searchParams.get('start') ?? '' };
}

async function status(userId = DEFAULT_AUTHOR_ID) {
  const response = await fetch(await url('/api/users/me/telegram'), {
    headers: { authorization: await authorization(stand.apps[0]!, userId) },
  });
  expect(response.status).toBe(200);
  return TelegramLinkStatusSchema.parse(await response.json());
}

let updateId = 1;

/** `/start <token>` from the private chat `chatId`, through the real webhook. */
function start(token: string, chatId = 777_000_001): Promise<string | undefined> {
  return send(`/start ${token}`, chatId);
}

/** A command from the private chat `chatId` through the real webhook; resolves with the reply. */
async function send(text: string, chatId = 777_000_001): Promise<string | undefined> {
  const before = sent.length;
  const response = await fetch(await url('/api/telegram/webhook'), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-telegram-bot-api-secret-token': WEBHOOK_SECRET,
    },
    body: JSON.stringify({
      update_id: updateId++,
      message: {
        message_id: updateId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: chatId, type: 'private', first_name: 'Ann' },
        from: { id: chatId, is_bot: false, first_name: 'Ann', language_code: 'en' },
        text,
        entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0]?.length ?? 0 }],
      },
    }),
  });
  expect(response.status).toBe(200);
  return sent.slice(before).find((message) => message.chatId === chatId)?.text;
}

function createUser(name: string) {
  return stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name,
      email: `${name.toLowerCase()}@users.invalid`,
      passwordHash: '!',
    },
  });
}

describe('Telegram linking', () => {
  it('links the chat with a fresh link, and the settings show it', async () => {
    expect(await status()).toEqual({ available: true, linked: false, linkedAt: null });
    const { token, expiresAt } = await startLink();
    const minutes = (new Date(expiresAt).getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(9);
    expect(minutes).toBeLessThanOrEqual(10);

    expect(await start(token)).toMatch(/^Done: Telegram is linked/);
    const linked = await status();
    expect(linked.linked).toBe(true);
    expect(linked.linkedAt).not.toBeNull();
    const user = await stand.prisma.user.findUniqueOrThrow({ where: { id: DEFAULT_AUTHOR_ID } });
    expect(user.telegramChatId).toBe(777_000_001n);
  });

  it('stores the hash of the token, never the token', async () => {
    const { token } = await startLink();
    const rows = await stand.prisma.telegramLinkToken.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.tokenHash).toBe(createHash('sha256').update(token).digest('hex'));
    expect(JSON.stringify(rows)).not.toContain(token);
  });

  it('works once: a second /start with the same token links nothing', async () => {
    const { token } = await startLink();
    expect(await start(token, 777_000_002)).toMatch(/^Done/);
    expect(await start(token, 777_000_003)).toMatch(/^This link has expired or was already used/);
    const user = await stand.prisma.user.findUniqueOrThrow({ where: { id: DEFAULT_AUTHOR_ID } });
    expect(user.telegramChatId).toBe(777_000_002n);
  });

  it('lets exactly one of two simultaneous /start with one token through', async () => {
    const { token } = await startLink();
    const replies = await Promise.all([start(token, 777_000_004), start(token, 777_000_005)]);
    expect(replies.filter((reply) => reply?.startsWith('Done'))).toHaveLength(1);
    expect(await stand.prisma.telegramLinkToken.count()).toBe(0);
  });

  it('refuses an expired token and deletes it', async () => {
    const { token } = await startLink();
    await stand.prisma.telegramLinkToken.updateMany({
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect(await start(token)).toMatch(/^This link has expired/);
    expect(await stand.prisma.telegramLinkToken.count()).toBe(0);
    expect((await status()).linked).toBe(false);
  });

  it('refuses a token replaced by a newer link', async () => {
    const first = await startLink();
    const second = await startLink();
    expect(await start(first.token)).toMatch(/^This link has expired/);
    expect(await start(second.token)).toMatch(/^Done/);
  });

  it("links another user's token to that user only, never to the current one", async () => {
    const other = await createUser('Other');
    const { token } = await startLink(other.id);
    expect(await start(token, 777_000_006)).toMatch(/^Done/);
    expect((await status(other.id)).linked).toBe(true);
    expect((await status()).linked).toBe(false);
  });

  it("never moves a chat linked to another account (someone else's link)", async () => {
    const attacker = await createUser('Attacker');
    expect(await start((await startLink()).token, 777_000_007)).toMatch(/^Done/);
    expect(await start((await startLink(attacker.id)).token, 777_000_007)).toMatch(
      /^This Telegram is already linked to another/,
    );
    expect((await status()).linked).toBe(true);
    expect((await status(attacker.id)).linked).toBe(false);
    const victim = await stand.prisma.user.findUniqueOrThrow({ where: { id: DEFAULT_AUTHOR_ID } });
    expect(victim.telegramChatId).toBe(777_000_007n);
  });

  it('names the linked account by its masked email', async () => {
    expect(await start((await startLink()).token, 777_000_009)).toContain('t***@users.invalid');
  });

  it('answers a re-sent /start that already worked with "already linked"', async () => {
    const { token } = await startLink();
    expect(await start(token, 777_000_010)).toMatch(/^Done/);
    expect(await start(token, 777_000_010)).toMatch(/^This Telegram is already linked to a /);
  });

  it('links one of two users racing for one chat, and refuses the other', async () => {
    const other = await createUser('Racer');
    const [mine, theirs] = await Promise.all([startLink(), startLink(other.id)]);
    await Promise.all([start(mine.token, 777_000_011), start(theirs.token, 777_000_011)]);
    // Both calls overlap, so each one's own reply cannot be told apart: read both from the chat.
    const replies = sent
      .filter((message) => String(message.chatId) === '777000011')
      .map((message) => message.text);
    expect(replies).toHaveLength(2);
    expect(replies.filter((reply) => reply.startsWith('Done'))).toHaveLength(1);
    expect(replies.filter((reply) => reply.includes('already linked to another'))).toHaveLength(1);
    const linked = await stand.prisma.user.count({ where: { telegramChatId: 777_000_011n } });
    expect(linked).toBe(1);
  });

  it('keeps one live link per user when two are requested at once', async () => {
    await Promise.all([startLink(), startLink()]);
    expect(await stand.prisma.telegramLinkToken.count()).toBe(1);
  });

  it("refuses a deactivated user's token", async () => {
    const other = await createUser('Gone');
    const { token } = await startLink(other.id);
    await stand.prisma.user.update({
      where: { id: other.id },
      data: { deactivatedAt: new Date() },
    });
    expect(await start(token, 777_000_008)).toMatch(/^This link has expired/);
  });

  it('answers 401 without a session', async () => {
    const response = await fetch(await url('/api/users/me/telegram/link'), { method: 'POST' });
    expect(response.status).toBe(401);
  });
});

describe('Telegram unlinking (UL-355)', () => {
  async function unlink(userId = DEFAULT_AUTHOR_ID): Promise<Response> {
    return fetch(await url('/api/users/me/telegram'), {
      method: 'DELETE',
      headers: { authorization: await authorization(stand.apps[0]!, userId) },
    });
  }

  it('/stop unlinks the chat and confirms', async () => {
    expect(await start((await startLink()).token, 777_000_101)).toMatch(/^Done/);
    expect(await send('/stop', 777_000_101)).toMatch(/^Telegram is unlinked/);
    expect(await status()).toEqual({ available: true, linked: false, linkedAt: null });
  });

  it('/stop from a chat that was never linked confirms without an error', async () => {
    expect(await send('/stop', 777_000_102)).toMatch(/^Telegram is unlinked/);
  });

  it('the settings button unlinks with 204, and the bot confirms in the chat', async () => {
    expect(await start((await startLink()).token, 777_000_103)).toMatch(/^Done/);
    const before = sent.length;
    expect((await unlink()).status).toBe(204);
    expect((await status()).linked).toBe(false);
    await waitFor(() => {
      expect(sent.slice(before)).toContainEqual({
        chatId: '777000103',
        text: expect.stringMatching(/^Telegram is unlinked/) as string,
      });
    });
  });

  it('the settings button answers 204 when nothing is linked', async () => {
    expect((await unlink()).status).toBe(204);
  });

  it('unlinks only the current user', async () => {
    const other = await createUser('Keeper');
    expect(await start((await startLink()).token, 777_000_106)).toMatch(/^Done/);
    expect(await start((await startLink(other.id)).token, 777_000_104)).toMatch(/^Done/);
    expect((await unlink()).status).toBe(204);
    expect((await status()).linked).toBe(false);
    expect((await status(other.id)).linked).toBe(true);
  });

  it('drops a pending link on unlink, so it cannot relink afterwards', async () => {
    expect(await start((await startLink()).token, 777_000_107)).toMatch(/^Done/);
    const pending = await startLink();
    expect((await unlink()).status).toBe(204);
    expect(await stand.prisma.telegramLinkToken.count()).toBe(0);
    expect(await start(pending.token, 777_000_107)).toMatch(/^This link has expired/);
    expect((await status()).linked).toBe(false);
  });

  it('unlinks the chat when the user blocks the bot', async () => {
    expect(await start((await startLink()).token, 777_000_105)).toMatch(/^Done/);
    const response = await fetch(await url('/api/telegram/webhook'), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': WEBHOOK_SECRET,
      },
      body: JSON.stringify({
        update_id: updateId++,
        my_chat_member: {
          chat: { id: 777_000_105, type: 'private', first_name: 'Ann' },
          from: { id: 777_000_105, is_bot: false, first_name: 'Ann' },
          date: Math.floor(Date.now() / 1000),
          old_chat_member: {
            status: 'member',
            user: { id: 515151, is_bot: true, first_name: 'T' },
          },
          new_chat_member: {
            status: 'kicked',
            until_date: 0,
            user: { id: 515151, is_bot: true, first_name: 'T' },
          },
        },
      }),
    });
    expect(response.status).toBe(200);
    expect((await status()).linked).toBe(false);
  });

  it('keeps a link made after a late "blocked" update', async () => {
    const blockedAt = Math.floor(Date.now() / 1000) - 60;
    expect(await start((await startLink()).token, 777_000_108)).toMatch(/^Done/);
    const response = await fetch(await url('/api/telegram/webhook'), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': WEBHOOK_SECRET,
      },
      body: JSON.stringify({
        update_id: updateId++,
        my_chat_member: {
          chat: { id: 777_000_108, type: 'private', first_name: 'Ann' },
          from: { id: 777_000_108, is_bot: false, first_name: 'Ann' },
          date: blockedAt,
          old_chat_member: {
            status: 'member',
            user: { id: 515151, is_bot: true, first_name: 'T' },
          },
          new_chat_member: {
            status: 'kicked',
            until_date: 0,
            user: { id: 515151, is_bot: true, first_name: 'T' },
          },
        },
      }),
    });
    expect(response.status).toBe(200);
    expect((await status()).linked).toBe(true);
  });
});
