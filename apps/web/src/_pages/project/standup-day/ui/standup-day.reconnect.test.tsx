import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { THREAD_REPLY_NEW_EVENT } from '@app/contracts';
import { useChannelAccessEvents } from '@/entities/channel';
import { PAGE_CONFIRM_LIMIT_MS, type StandupAnswer } from '@/shared/api';
import { standupSummaryMock } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import {
  addVisibilityStyles,
  isInView,
  openReconnectingPage,
  resetReconnectsAround,
  seededRandom,
  sees,
  startTestSession,
  wait,
} from '@/shared/lib/testing';
import { resetAnswerDrafts } from '../model/drafts';
import { StandupDay } from './standup-day';

vi.mock('socket.io-client', () => ({ io: vi.fn() }));

const runUrl = '/api/workspaces/team/projects/WEB/standup/runs/2026-12-10';
const channelId = '019a8f00-0000-7000-8000-000000000101';
const rootId = '019a8f00-0000-7000-8000-000000000401';
const ada = '019a8f00-0000-7000-8000-000000000501';
const done = '019a8f00-0000-7000-8000-000000000201';
const blocked = '019a8f00-0000-7000-8000-000000000202';
const progress = 'The search index is rebuilt and the results page is out.';

let question: string;
let theirs: string;
let myAnswer: StandupAnswer | null;
let sent: unknown[];
let removeStyles: () => void;

const mine = (text: string, version = 1): StandupAnswer => ({
  runId: '019a8f00-0000-7000-8000-000000000310',
  messageId: '019a8f00-0000-7000-8000-000000000602',
  version,
  editedInThread: false,
  answers: [{ questionId: done, text }],
  createdAt: '2026-12-10T01:00:00.000Z',
  updatedAt: '2026-12-10T01:00:00.000Z',
});
const day = () => ({
  id: '019a8f00-0000-7000-8000-000000000310',
  localDate: '2026-12-10',
  questions: [
    { id: done, text: question },
    { id: blocked, text: 'Old second?' },
  ],
  channelId,
  threadRootId: rootId,
  answerCount: 1,
  createdAt: '2026-12-10T00:00:00.000Z',
  myAnswer,
  canAnswer: true,
  participation: { answered: [{ id: ada, name: 'Ada' }], pending: [] },
});
const reply = () => ({
  id: '019a8f00-0000-7000-8000-000000000601',
  channelId,
  authorId: ada,
  clientMsgId: '019a8f00-0000-7000-8000-000000000601',
  body: theirs,
  createdAt: '2026-12-10T01:00:00.000Z',
  version: 1,
  editedAt: null,
  deletedAt: null,
  deletedByModerator: false,
  parentId: rootId,
  threadSeq: 1,
});

resetReconnectsAround();

beforeEach(() => {
  removeStyles = addVisibilityStyles();
  startTestSession();
  // No random spread: a catch-up reads at once.
  vi.spyOn(Math, 'random').mockReturnValue(0);
  question = 'Old first?';
  theirs = 'Their old answer';
  myAnswer = null;
  sent = [];
  server.use(
    http.get('*/api/workspaces/team/members', () =>
      HttpResponse.json([{ userId: ada, name: 'Ada', role: 'MEMBER' }]),
    ),
    http.put(`*${runUrl}/answer`, async ({ request }) => {
      const body = (await request.json()) as { answers: StandupAnswer['answers'] };
      sent.push(body);
      myAnswer = { ...mine('', (myAnswer?.version ?? 0) + 1), answers: body.answers };
      return HttpResponse.json(myAnswer);
    }),
    http.post(`*${runUrl}/summary`, () => {
      sent.push('summary');
      return HttpResponse.json(standupSummaryMock(), { status: 202 });
    }),
  );
});

afterEach(() => {
  removeStyles();
  resetAnswerDrafts();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const open = async () => {
  const page = await openReconnectingPage({
    ui: <StandupDay workspaceSlug="team" projectKey="WEB" localDate="2026-12-10" aiAssistant />,
    useEvents: useChannelAccessEvents,
    parts: {
      day: { url: runUrl, body: day },
      thread: {
        url: `/api/channels/${channelId}/messages/${rootId}/replies`,
        body: () => ({ root: {}, replies: [reply()], hasMore: false }),
      },
      summary: { url: `${runUrl}/summary`, body: () => standupSummaryMock({ canGenerate: true }) },
    },
    ready: 'Old second?',
  });
  await screen.findByText(theirs);
  await screen.findByText(progress);
  await page.settled();
  return page;
};
const field = (id = done) => document.querySelector<HTMLTextAreaElement>(`textarea[name="${id}"]`)!;
const button = (name: string) =>
  screen.getByText(name, { selector: 'button, button *' }).closest('button')!;
const send = () => button('Send');

describe('the standup day after a reconnect (UL-1126)', () => {
  it.each(['broken', 'unreachable'] as const)(
    'hides everything old after a failed reread (%s) until one succeeds',
    async (mode) => {
      myAnswer = mine('My old answer');
      const page = await open();
      const old = ['Old first?', 'Old second?', 'My old answer', theirs, 'Ada', progress];
      for (const text of old) expect(sees(text)).toBe(true);
      await page.lose(mode);
      for (const text of old) expect(sees(text)).toBe(false);
      // One notice for the whole page; the way back and the date, which is in the address, stay.
      expect(page.notices()).toHaveLength(1);
      expect(isInView(screen.getByRole('heading', { level: 1 }))).toBe(true);
      expect(isInView(screen.getByRole('link', { name: 'Back to the standup' }))).toBe(true);
      expect(button('Save changes')).toBeDisabled();
      expect(sees('You can send once the page has loaded again')).toBe(true);

      const reads = { ...page.api.reads };
      await page.bringBack();
      for (const text of old) expect(sees(text)).toBe(true);
      expect(page.notices()).toHaveLength(0);
      expect(page.api.reads).toEqual({
        day: reads.day + 1,
        thread: reads.thread + 1,
        summary: reads.summary + 1,
      });
      expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();
    },
    15_000,
  );

  it('reads each part once after a reconnect', async () => {
    const page = await open();
    const before = { ...page.api.reads };
    page.reconnect();
    await page.settled();
    await wait(100);
    expect(page.api.reads).toEqual({
      day: before.day + 1,
      thread: before.thread + 1,
      summary: before.summary + 1,
    });
  });

  it('an event brings nothing back without an answer, and the page with one', async () => {
    const page = await open();
    await page.lose();
    page.hear(THREAD_REPLY_NEW_EVENT, { reply: reply() });
    await wait(1100);
    await page.settled();
    expect(sees('Old second?')).toBe(false);
    page.setAll('good');
    page.hear(THREAD_REPLY_NEW_EVENT, { reply: reply() });
    await wait(1100);
    await page.settled();
    expect(sees('Old second?')).toBe(true);
  }, 15_000);

  it('hides the page, also the AI summary, after the limit without an answer', async () => {
    const page = await open();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    page.setAll('held');
    page.reconnect();
    await act(() => vi.advanceTimersByTimeAsync(PAGE_CONFIRM_LIMIT_MS - 1500));
    expect(sees('Old second?')).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(1600));
    for (const text of ['Old second?', theirs, progress]) expect(sees(text)).toBe(false);
    vi.useRealTimers();
    page.setAll('good');
    page.release();
    await page.settled();
    for (const text of ['Old second?', theirs, progress]) expect(sees(text)).toBe(true);
  }, 20_000);

  it('what is typed stays with its focus, and is sent only after the day is back', async () => {
    const page = await open();
    await page.user.type(field(), 'Half a');
    field().setSelectionRange(1, 3);
    const typed = field();
    await page.lose();
    expect(isInView(typed)).toBe(true);
    expect(isInView(field(blocked))).toBe(false);
    expect(typed).toHaveFocus();
    expect([typed.selectionStart, typed.selectionEnd]).toEqual([1, 3]);
    expect(typed).toHaveAccessibleName('Answer 1');
    await page.user.type(typed, ' thought');
    expect(send()).toBeDisabled();
    fireEvent.submit(typed.closest('form')!);
    await wait(50);
    expect(sent).toEqual([]);

    await page.bringBack('reconnect');
    expect(field()).toBe(typed);
    expect(typed).toHaveFocus();
    expect(typed).toHaveAccessibleName('Old first?');
    const { value } = typed;
    await page.user.click(send());
    await page.settled();
    expect(sent).toEqual([{ answers: [{ questionId: done, text: value.trim() }], base: null }]);
  }, 15_000);

  it('an empty field keeps the focus that it has, and goes without it', async () => {
    const page = await open();
    await page.user.click(field(blocked));
    await page.lose();
    expect(field(blocked)).toHaveFocus();
    expect(isInView(field(blocked))).toBe(true);
    expect(isInView(field())).toBe(false);
    await page.user.type(field(blocked), 'x');
    await page.user.clear(field(blocked));
    expect(field(blocked)).toHaveFocus();
    act(() => {
      field(blocked).blur();
    });
    await page.bringBack();
    // Nothing is left to be asked about: it says what is saved.
    expect(screen.queryByText('Discard my changes')).not.toBeInTheDocument();
  }, 15_000);

  it('a text taken back while the page is hidden is no draft over an answer saved since', async () => {
    myAnswer = mine('My old answer');
    const page = await open();
    fireEvent.change(field(), { target: { value: 'My old answer!' } });
    await page.lose();
    fireEvent.change(field(), { target: { value: 'My old answer' } });
    expect(isInView(field())).toBe(true);
    await page.bringBack();
    expect(screen.queryByText('Discard my changes')).not.toBeInTheDocument();
    expect(field()).toHaveValue('My old answer');
  }, 15_000);

  it('asks about an answer that was saved elsewhere meanwhile', async () => {
    myAnswer = mine('My old answer');
    const page = await open();
    fireEvent.change(field(), { target: { value: 'Typed here' } });
    await page.lose();
    myAnswer = mine('From the other tab', 2);
    await page.bringBack();
    expect(sees('From the other tab')).toBe(true);
    expect(field()).toHaveValue('Typed here');
    await page.lose();
    expect(sees('From the other tab')).toBe(false);
    expect(sees('Keep my text')).toBe(false);
    expect(isInView(field())).toBe(true);
  }, 15_000);

  it('the answers alone are hidden while only their thread fails', async () => {
    const page = await open();
    page.api.modes.thread = 'broken';
    page.reconnect();
    await page.settled();
    expect(sees(theirs)).toBe(false);
    for (const text of ['Old second?', 'Open the thread in the channel', progress]) {
      expect(sees(text)).toBe(true);
    }
    expect(page.notices()).toHaveLength(1);
    expect(page.notices()[0]).toHaveTextContent('Couldn’t load the answers');
    expect(field()).toBeEnabled();
    await page.bringBack();
    expect(sees(theirs)).toBe(true);
    expect(page.notices()).toHaveLength(0);
    expect(screen.getByRole('link', { name: 'Open the thread in the channel' })).toHaveFocus();
  }, 15_000);

  it('a late summary is hidden alone, and a press asks for it again without making a new one', async () => {
    const page = await open();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    page.api.modes.summary = 'held';
    page.reconnect();
    await act(() => vi.advanceTimersByTimeAsync(PAGE_CONFIRM_LIMIT_MS + 100));
    vi.useRealTimers();
    expect(sees(progress)).toBe(false);
    expect(sees(theirs)).toBe(true);
    expect(sees('Checking whether this summary is still up to date.')).toBe(true);
    page.setAll('good');
    const before = page.api.reads.summary;
    const summary = screen.getByRole('region', { name: 'AI summary' });
    await page.user.click(within(summary).getByRole('button'));
    await waitFor(() => {
      expect(sees(progress)).toBe(true);
    });
    expect(page.api.reads.summary).toBe(before + 1);
    expect(sent).toEqual([]);
    page.release();
    await page.settled();
  }, 20_000);

  it('a refusal stays one: a later failure brings nothing of the day back', async () => {
    const page = await open();
    fireEvent.change(field(), { target: { value: 'Typed here' } });
    await page.lose('refused');
    await page.lose();
    for (const text of ['Old second?', theirs, progress]) {
      expect(document.body.innerHTML).not.toContain(text);
    }
    // To copy it.
    expect(sees('Typed here')).toBe(true);
    await page.bringBack('reconnect');
    expect(sees('Old second?')).toBe(true);
    expect(field()).toHaveValue('Typed here');
  }, 15_000);
});

describe('the standup day in any order of typing, sends, events and lost connections', () => {
  it.each(Array.from({ length: 12 }, (_, n) => n + 1))(
    'shows only what is confirmed, loses nothing typed and sends nothing unconfirmed (seed %i)',
    async (seed) => {
      const page = await open();
      const next = seededRandom(seed);
      const pick = <T,>(items: readonly T[]) => items[Math.floor(next() * items.length)]!;
      const log: string[] = [];
      let typed: string | undefined;
      let count = 0;
      const steps = {
        mode: () => {
          const part = pick(['day', 'thread', 'summary'] as const);
          page.api.modes[part] = pick(['good', 'broken', 'unreachable'] as const);
        },
        good: () => {
          page.setAll('good');
        },
        reconnect: () => {
          page.reconnect();
        },
        event: () => {
          page.hear(THREAD_REPLY_NEW_EVENT, { reply: reply() });
        },
        theirs: () => {
          count += 1;
          theirs = `Theirs ${String(count)}`;
          question = `First ${String(count)}?`;
        },
        type: () => {
          count += 1;
          typed = `Mine ${String(count)}`;
          fireEvent.change(field(), { target: { value: typed } });
        },
        send: () => {
          const before = sent.length;
          const isReady = typed !== undefined && !button(sendLabel()).disabled;
          expect(button(sendLabel()).disabled).toBe(!page.api.confirmed.day);
          fireEvent.submit(field().closest('form')!);
          return { before, isReady };
        },
        retry: () => {
          const [notice] = page.notices();
          if (notice) fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }));
        },
      };
      const sendLabel = () => (screen.queryByText('Save changes') ? 'Save changes' : 'Send');
      const names = [...Object.keys(steps), 'reconnect', 'type', 'good'] as (keyof typeof steps)[];
      for (let n = 0; n < 40; n += 1) {
        const name = pick(names);
        log.push(name);
        const where = `seed ${String(seed)}: ${log.join(', ')}`;
        const result = steps[name]();
        if (result) {
          await waitFor(() => {
            expect(page.queryClient.isMutating()).toBe(0);
          });
          await page.settled();
          if (result.isReady) {
            expect(sent, where).toHaveLength(result.before + 1);
            expect(sent.at(-1)).toMatchObject({ answers: [{ text: typed }] });
            typed = undefined;
          } else if (!page.api.confirmed.day) expect(sent, where).toHaveLength(result.before);
        }
        await page.settled();
        // An event may have a read of its own on its way.
        await waitFor(() => {
          const { confirmed } = page.api;
          expect(sees('Old second?'), where).toBe(confirmed.day);
          const answers = screen.queryByText(/^(Their old|Theirs)/);
          expect(answers !== null && isInView(answers), where).toBe(
            confirmed.day && confirmed.thread,
          );
          if (sees(progress)) expect(confirmed.day && confirmed.summary, where).toBe(true);
          expect(page.notices().length, where).toBe(confirmed.day && confirmed.thread ? 0 : 1);
        });
        if (typed !== undefined) {
          expect(field(), where).toHaveValue(typed);
          expect(isInView(field()), where).toBe(true);
        }
      }
    },
    60_000,
  );
});
