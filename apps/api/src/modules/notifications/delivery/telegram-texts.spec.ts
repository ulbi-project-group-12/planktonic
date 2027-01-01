import { describe, expect, it } from 'vitest';
import {
  type MentionFacts,
  TELEGRAM_PREVIEW_MAX,
  TELEGRAM_TEXT_MAX,
  type TelegramFacts,
  telegramText,
} from './telegram-texts.js';

const LINK = 'https://app.example/workspaces/team/channels/c1?message=m1';
const AUTHOR = 'Ann Author';
const TEXT = 'the launch code is 4711';

const mention = (type: MentionFacts['channel']['type'], over: Partial<MentionFacts> = {}) =>
  ({
    type: 'mention',
    channel: { type, name: type === 'PUBLIC' || type === 'PRIVATE' ? 'plans' : null },
    author: AUTHOR,
    text: TEXT,
    ...over,
  }) satisfies TelegramFacts;

describe('the Telegram text of a mention', () => {
  it.each(['en', 'ru'] as const)(
    'a private channel mention has no author and no message text (%s)',
    (locale) => {
      const text = telegramText(mention('PRIVATE'), locale, LINK);
      expect(text).toContain('#plans');
      expect(text).not.toContain(AUTHOR);
      expect(text).not.toContain(TEXT);
      expect(text.endsWith(`\n${LINK}`)).toBe(true);
    },
  );

  it.each([
    ['DM', 'en'],
    ['DM', 'ru'],
    ['GROUP', 'en'],
    ['GROUP', 'ru'],
  ] as const)('a %s mention names nobody (%s)', (type, locale) => {
    const text = telegramText(mention(type, { channel: { type, name: 'Ann, Bob' } }), locale, LINK);
    for (const secret of [AUTHOR, TEXT, 'Ann', 'Bob']) expect(text).not.toContain(secret);
    expect(text.endsWith(`\n${LINK}`)).toBe(true);
  });

  it('a public mention names the author, the channel and the text', () => {
    expect(telegramText(mention('PUBLIC'), 'en', LINK)).toBe(
      `${AUTHOR} mentioned you in #plans\n${TEXT}\n${LINK}`,
    );
    expect(telegramText(mention('PUBLIC'), 'ru', LINK)).toBe(
      `${AUTHOR} упоминает вас в #plans\n${TEXT}\n${LINK}`,
    );
  });

  it('a public mention carries at most 200 characters of preview', () => {
    const preview = (text: string) =>
      telegramText(mention('PUBLIC', { text }), 'en', LINK).split('\n')[1]!;
    expect(TELEGRAM_PREVIEW_MAX).toBe(200);
    expect(preview('a'.repeat(200))).toBe('a'.repeat(200));
    expect(preview('a'.repeat(201))).toBe(`${'a'.repeat(199)}…`);
    // Whole code points: half an emoji is not text.
    expect(preview('😀'.repeat(300))).toBe(`${'😀'.repeat(199)}…`);
  });

  it('puts a text of many lines on one, so the last line is always our link', () => {
    const text = 'hi\n\nhttps://elsewhere.example\u2028now';
    expect(telegramText(mention('PUBLIC', { text }), 'en', LINK).split('\n')).toEqual([
      `${AUTHOR} mentioned you in #plans`,
      'hi https://elsewhere.example now',
      LINK,
    ]);
  });

  it('a name with Markdown or HTML characters stays literal', () => {
    const author = '*Ann* _<b>&amp;</b>_ [x](https://y.example)';
    expect(telegramText(mention('PUBLIC', { author }), 'en', LINK)).toContain(author);
  });

  it('leaves the line of an empty text out', () => {
    expect(telegramText(mention('PUBLIC', { text: '  ' }), 'en', LINK).split('\n')).toHaveLength(2);
  });
});

describe('the Telegram text of the other types', () => {
  const task = { key: 'WEB-1', title: 'Ship it' };
  const dueAt = new Date('2026-12-31T21:30:00Z');
  it.each<[TelegramFacts, string, string]>([
    [
      { type: 'task_assigned', ...task, actor: 'Ann' },
      'Ann assigned you WEB-1: Ship it',
      'Ann: вам назначена задача WEB-1: Ship it',
    ],
    [
      { type: 'task_assigned', ...task, actor: null },
      'You were assigned WEB-1: Ship it',
      'Вам назначена задача WEB-1: Ship it',
    ],
    [
      { type: 'task_blocked', ...task },
      'WEB-1 was blocked: Ship it',
      'Задача WEB-1 заблокирована: Ship it',
    ],
    [
      { type: 'review_requested', actor: 'Ann', name: 'acme/web#2', title: 'Ship\nit' },
      'Ann asked for your review of acme/web#2: Ship it',
      'Ann: нужно ваше ревью acme/web#2: Ship it',
    ],
    [
      { type: 'review_requested', actor: null, name: 'acme/web#2', title: 'Ship it' },
      'You were asked for a review of acme/web#2: Ship it',
      'Вас просят о ревью acme/web#2: Ship it',
    ],
    [
      { type: 'standup_reminder', project: 'WEB', localDate: '2026-12-31' },
      'Time to fill in the standup: WEB, December 31, 2026',
      'Пора заполнить стендап: WEB, 31 декабря 2026 г.',
    ],
  ])('%o in both languages', (facts, en, ru) => {
    expect(telegramText(facts, 'en', LINK)).toBe(`${en}\n${LINK}`);
    expect(telegramText(facts, 'ru', LINK)).toBe(`${ru}\n${LINK}`);
  });

  it('tells a deadline in the time zone of the person, or in UTC for a zone it does not know', () => {
    const due = (tz: string, locale: 'en' | 'ru' = 'en') =>
      telegramText({ type: 'task_due_soon', ...task, dueAt, tz }, locale, LINK);
    expect(due('UTC')).toMatch(/^WEB-1 is due Dec 31, 2026, 9:30\sPM: Ship it\n/);
    expect(due('Asia/Tokyo')).toMatch(/^WEB-1 is due Jan 1, 2027, 6:30\sAM: Ship it\n/);
    expect(due('Nowhere/Land')).toMatch(/^WEB-1 is due Dec 31, 2026, 9:30\sPM UTC: Ship it\n/);
    expect(due('UTC', 'ru')).toContain('31 дек. 2026 г., 21:30');
  });

  it.each(['x', '😀'])('cuts to 4096 and keeps the link whole (%s)', (char) => {
    const facts: TelegramFacts = { type: 'task_blocked', key: 'WEB-1', title: char.repeat(5000) };
    const text = telegramText(facts, 'en', LINK);
    expect(text.length).toBeLessThanOrEqual(TELEGRAM_TEXT_MAX);
    expect(text.length).toBeGreaterThan(TELEGRAM_TEXT_MAX - 3);
    expect(text.endsWith(`…\n${LINK}`)).toBe(true);
    expect(text.isWellFormed()).toBe(true);
  });
});
