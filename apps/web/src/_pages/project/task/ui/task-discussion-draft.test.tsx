import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { io } from 'socket.io-client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dropDiscussionDrafts } from '@/entities/task';
import { resetConnectionStore, resetSocket, sessionStore, signOut } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { TaskDiscussion } from './task-discussion';

vi.mock('socket.io-client', () => ({ io: vi.fn() }));

const CHANNEL = '0198e99f-5b4d-7b3f-b58f-0e675c876e01';
const ME = '0198e99f-5b4d-7b3f-b58f-0e675c876e04';
const ROOT = '0198e99f-5b4d-7b3f-b58f-0e675c876e02';
const OTHER_ROOT = '0198e99f-5b4d-7b3f-b58f-0e675c876e05';
const LOST = 'The reply may already be posted';

type Outcome = 'sent' | 'refused' | 'lost' | 'forbidden' | 'gone';

interface Sent {
  rootId: string;
  body: string;
  clientMsgId: string;
  answer: (outcome: Outcome) => void;
}

const message = (id: string, body: string, clientMsgId = id) => ({
  id,
  channelId: CHANNEL,
  authorId: ME,
  clientMsgId,
  body,
  createdAt: '2026-12-10T10:00:00.000Z',
  version: 1,
  editedAt: null,
  deletedAt: null,
  deletedByModerator: false,
});

const failure = (status: number, code: string) =>
  HttpResponse.json({ statusCode: status, code, message: 'no' }, { status });

/** The api behind the cards. A reply waits in `sent` until its `answer` is called. */
function setUp() {
  vi.mocked(io).mockImplementation((() => ({
    on: vi.fn(),
    off: vi.fn(),
    emit: vi.fn(),
    io: { on: vi.fn(), off: vi.fn() },
    connect: vi.fn(),
    disconnect: vi.fn(),
    connected: false,
    active: true,
  })) as unknown as typeof io);
  const sent: Sent[] = [];
  const reads: string[] = [];
  /** While it is on, reads wait here with the answer they were given. */
  const held = { isOn: false, reads: [] as (() => void)[] };
  const stored = new Map<string, object[]>();
  const store = (rootId: string, body: string, clientMsgId: string) => {
    const known = stored.get(rootId) ?? [];
    const threadSeq = known.length + 1;
    const id = `019a8f00-0000-7000-8000-${rootId.slice(-4)}${String(threadSeq).padStart(8, '0')}`;
    const reply = { ...message(id, body, clientMsgId), parentId: rootId, threadSeq };
    stored.set(rootId, [...known, reply]);
    return reply;
  };
  server.use(
    http.get('/api/workspaces/alpha/members', () => HttpResponse.json([])),
    http.get('/api/auth/me', () => HttpResponse.json({ id: ME, name: 'Me' })),
    http.get(`/api/channels/${CHANNEL}/messages/:rootId/replies`, async ({ params }) => {
      const rootId = String(params.rootId);
      reads.push(rootId);
      const answer = HttpResponse.json({
        root: { ...message(rootId, `root ${rootId.slice(-1)}`), seq: '1' },
        replies: stored.get(rootId) ?? [],
        hasMore: false,
      });
      if (held.isOn) await new Promise<void>((resolve) => held.reads.push(resolve));
      return answer;
    }),
    http.post(`/api/channels/${CHANNEL}/messages/:rootId/replies`, async ({ params, request }) => {
      const rootId = String(params.rootId);
      const { body, clientMsgId } = (await request.json()) as Sent;
      const outcome = await new Promise<Outcome>((answer) => {
        sent.push({ rootId, body, clientMsgId, answer });
      });
      if (outcome === 'sent') {
        return HttpResponse.json(store(rootId, body, clientMsgId), { status: 201 });
      }
      if (outcome === 'lost') return new HttpResponse(null, { status: 502 });
      if (outcome === 'forbidden') return failure(403, 'message.send_forbidden');
      if (outcome === 'gone') return failure(404, 'channel.not_found');
      return failure(429, 'rate_limit.exceeded');
    }),
  );
  return { sent, reads, held, store };
}

const threadOf = (rootId: string) => ({ readable: true as const, rootId, channelId: CHANNEL });
const card = (rootId: string | null) => (
  <TaskDiscussion
    workspaceSlug="alpha"
    thread={rootId === null ? { readable: false } : threadOf(rootId)}
  />
);
const open = async (rootId: string) => {
  const view = renderWithApi(card(rootId));
  await screen.findByText(`root ${rootId.slice(-1)}`);
  return view;
};
const field = () => screen.getByRole('textbox', { name: 'Reply to the discussion' });
const settle = (ms = 40) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));
const waitForSent = (sent: Sent[], count: number) =>
  waitFor(() => {
    expect(sent).toHaveLength(count);
  });

beforeEach(() => {
  // Ends the session of the test before, and its drafts with it.
  sessionStore.setState({ accessToken: 'before' });
  sessionStore.setState({ accessToken: undefined });
  resetConnectionStore();
  resetSocket();
  sessionStore.setState({ accessToken: 'token' });
});

describe('The unsent reply of a closed card', () => {
  it('is there again, and on no other thread', async () => {
    setUp();
    const first = await open(ROOT);
    await userEvent.type(field(), 'typed');
    first.unmount();
    const other = await open(OTHER_ROOT);
    expect(field()).toHaveValue('');
    other.unmount();
    await open(ROOT);
    expect(field()).toHaveValue('typed');
  });

  it('keeps the text, the key and the error of a reply that fails after the close', async () => {
    const { sent } = setUp();
    const first = await open(ROOT);
    await userEvent.type(field(), 'mine{Enter}');
    await waitForSent(sent, 1);
    first.unmount();
    sent[0]!.answer('lost');
    await settle();
    await open(ROOT);
    expect(field()).toHaveValue('mine');
    expect(screen.getByText(LOST)).toBeInTheDocument();
    await userEvent.type(field(), '{Enter}');
    await waitForSent(sent, 2);
    expect(sent[1]!.clientMsgId).toBe(sent[0]!.clientMsgId);
    sent[1]!.answer('sent');
    await waitFor(() => {
      expect(field()).toHaveValue('');
    });
  });

  it.each<Outcome>(['forbidden', 'gone'])(
    'says why a reply was %s after the close',
    async (how) => {
      const { sent } = setUp();
      const first = await open(ROOT);
      await userEvent.type(field(), 'mine{Enter}');
      await waitForSent(sent, 1);
      first.unmount();
      sent[0]!.answer(how);
      await settle();
      await open(ROOT);
      expect(screen.getByText('The reply was not sent')).toBeInTheDocument();
      expect(field()).toHaveValue('mine');
    },
  );

  it('goes when the reply arrives after the close, and the reply is sent once', async () => {
    const { sent } = setUp();
    const first = await open(ROOT);
    await userEvent.type(field(), 'mine{Enter}');
    await waitForSent(sent, 1);
    first.unmount();
    const again = await open(ROOT);
    // Still on its way: a second Enter sends nothing.
    await userEvent.type(field(), '{Enter}');
    sent[0]!.answer('sent');
    await waitFor(() => {
      expect(field()).toHaveValue('');
    });
    // The card opened since shows it, whichever sent it.
    expect(await screen.findByText('mine')).toBeInTheDocument();
    expect(sent).toHaveLength(1);
    again.unmount();
    await open(ROOT);
    expect(field()).toHaveValue('');
  });

  it('leaves the text typed since', async () => {
    const { sent } = setUp();
    await open(ROOT);
    await userEvent.type(field(), 'mine{Enter}');
    await waitForSent(sent, 1);
    fireEvent.change(field(), { target: { value: 'newer' } });
    sent[0]!.answer('sent');
    expect(await screen.findByText('mine')).toBeInTheDocument();
    expect(field()).toHaveValue('newer');
  });

  it('is cleared when the thread, read again, has the reply whose answer was lost', async () => {
    const { sent, store } = setUp();
    const first = await open(ROOT);
    await userEvent.type(field(), 'mine{Enter}');
    await waitForSent(sent, 1);
    first.unmount();
    store(ROOT, 'mine', sent[0]!.clientMsgId);
    sent[0]!.answer('lost');
    await settle();
    await open(ROOT);
    await waitFor(() => {
      expect(field()).toHaveValue('');
    });
    expect(screen.queryByText(LOST)).toBeNull();
  });

  it('is shared by two cards of one thread', async () => {
    setUp();
    renderWithApi(
      <>
        {card(ROOT)}
        {card(ROOT)}
      </>,
    );
    const fields = screen.getAllByRole('textbox');
    await userEvent.type(fields[0]!, 'both');
    expect(fields[1]).toHaveValue('both');
  });

  it('goes with the session, and a late answer brings nothing back', async () => {
    const { sent } = setUp();
    const first = await open(ROOT);
    await userEvent.type(field(), 'mine{Enter}');
    await waitForSent(sent, 1);
    first.unmount();
    act(() => {
      sessionStore.setState({ accessToken: undefined });
      sessionStore.setState({ accessToken: 'next' });
    });
    const next = await open(ROOT);
    expect(field()).toHaveValue('');
    next.unmount();
    sent[0]!.answer('lost');
    await settle();
    await open(ROOT);
    expect(field()).toHaveValue('');
    expect(screen.queryByText(LOST)).toBeNull();
  });

  it('leaves the other card as it is when one of two is closed', async () => {
    const { reads } = setUp();
    const cards = (keys: string[]) => (
      <>
        {keys.map((key) => (
          <div key={key}>{card(ROOT)}</div>
        ))}
      </>
    );
    const { rerender } = renderWithApi(cards(['a', 'b']));
    await waitFor(() => {
      expect(screen.getAllByText('root 2')).toHaveLength(2);
    });
    const before = reads.length;
    rerender(cards(['b']));
    expect(screen.getByText('root 2')).toBeInTheDocument();
    await settle();
    expect(reads).toHaveLength(before);
  });

  it('takes no answer from the press on sign-out on', async () => {
    const { sent } = setUp();
    let leave: () => void = () => undefined;
    server.use(
      http.post('/api/auth/logout', async () => {
        await new Promise<void>((resolve) => {
          leave = resolve;
        });
        return new HttpResponse(null, { status: 204 });
      }),
    );
    await open(ROOT);
    await userEvent.type(field(), 'mine{Enter}');
    await waitForSent(sent, 1);
    let isLeft: Promise<void> = Promise.resolve();
    act(() => {
      isLeft = signOut();
    });
    sent[0]!.answer('sent');
    await settle();
    expect(screen.queryByText('mine', { ignore: 'textarea' })).toBeNull();
    leave();
    await act(() => isLeft);
    expect(field()).toHaveValue('');
  });

  it('goes with the channel the person has left, whatever is answered later', async () => {
    const { sent } = setUp();
    const first = await open(ROOT);
    await userEvent.type(field(), 'mine{Enter}');
    await waitForSent(sent, 1);
    first.unmount();
    dropDiscussionDrafts(CHANNEL.toUpperCase());
    // Back in the channel, with another reply.
    await open(ROOT);
    expect(field()).toHaveValue('');
    fireEvent.change(field(), { target: { value: 'mine' } });
    sent[0]!.answer('lost');
    await settle();
    expect(screen.queryByText(LOST)).toBeNull();
    await userEvent.type(field(), '{Enter}');
    await waitForSent(sent, 2);
    expect(sent[1]!.clientMsgId).not.toBe(sent[0]!.clientMsgId);
  });

  it('sends a text that is the name of an object method', async () => {
    const { sent } = setUp();
    await open(ROOT);
    await userEvent.type(field(), 'constructor{Enter}');
    await waitForSent(sent, 1);
    expect(sent[0]!.clientMsgId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('brings the reply to the card whose thread was offered again during the send', async () => {
    const { sent, held } = setUp();
    const { rerender } = await open(ROOT);
    await userEvent.type(field(), 'mine{Enter}');
    await waitForSent(sent, 1);
    held.isOn = true;
    rerender(card(null));
    rerender(card(ROOT));
    // The api has answered this read before it stores the reply.
    await waitFor(() => {
      expect(held.reads).toHaveLength(1);
    });
    sent[0]!.answer('sent');
    await waitFor(() => {
      expect(field()).toHaveValue('');
    });
    held.reads[0]!();
    expect(await screen.findByText('mine')).toBeInTheDocument();
  });

  it('brings nothing of a thread that is closed by the answer', async () => {
    const { sent } = setUp();
    const { rerender } = await open(ROOT);
    await userEvent.type(field(), 'mine{Enter}');
    await waitForSent(sent, 1);
    rerender(card(null));
    sent[0]!.answer('sent');
    await waitFor(() => {
      expect(screen.queryByRole('textbox')).toBeNull();
    });
    expect(screen.queryByText('mine')).toBeNull();
    expect(screen.queryByText('root 2')).toBeNull();
  });

  it('is not shown without access, and is there once the thread may be read', async () => {
    setUp();
    const first = await open(ROOT);
    await userEvent.type(field(), 'typed');
    first.rerender(card(null));
    expect(field()).toHaveValue('typed');
    first.unmount();
    const { rerender } = renderWithApi(card(null));
    expect(screen.queryByRole('textbox')).toBeNull();
    rerender(card(ROOT));
    expect(screen.queryByRole('textbox')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Show the discussion' }));
    expect(field()).toHaveValue('typed');
  });
});

/** Small and seeded, so that a failure can be run again. */
function randomOf(seed: number) {
  let state = seed * 0x9e3779b9;
  return (limit: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296) * limit);
  };
}

/** The actions of a random order, the common ones more often. */
const ACTIONS = [
  ...Array<'type'>(5).fill('type'),
  ...Array<'send'>(5).fill('send'),
  ...Array<'answer'>(4).fill('answer'),
  ...Array<'open'>(3).fill('open'),
  'close' as const,
  'access' as const,
  'end' as const,
  'late' as const,
];

describe('The unsent reply in any order of events', () => {
  it.each(Array.from({ length: 40 }, (_, seed) => seed + 1))(
    'order %i',
    async (seed) => {
      const random = randomOf(seed);
      const { sent } = setUp();
      const roots = [ROOT, OTHER_ROOT];
      /** What each field has to hold. */
      const texts = new Map<string, string>();
      /** Per thread, the reply on its way that belongs to the draft. */
      const pending = new Map<string, Sent>();
      /** Replies on their way whose draft is gone. */
      const late: Sent[] = [];
      /** What the threads have to show. */
      const posted = new Map<string, string[]>(roots.map((rootId) => [rootId, []]));
      let shown = { rootId: ROOT, isReadable: true, view: await open(ROOT) };
      const log: string[] = [];
      for (let step = 0; step < 40; step += 1) {
        const action = ACTIONS[random(ACTIONS.length)]!;
        log.push(action);
        const { rootId, isReadable, view } = shown;
        if (action === 'open' || action === 'close') {
          view.unmount();
          // A closed card may get its answer before the next one is open.
          const one = pending.get(rootId);
          if (action === 'close' && one) {
            pending.delete(rootId);
            one.answer('refused');
            await settle(10);
          }
          const next = roots[random(2)]!;
          shown = { rootId: next, isReadable: true, view: await open(next) };
        } else if (action === 'type' && isReadable) {
          const text = `text ${String(step)}`;
          fireEvent.change(field(), { target: { value: text } });
          texts.set(rootId, text);
        } else if (action === 'send' && isReadable) {
          const count = sent.length;
          const text = texts.get(rootId) ?? '';
          await screen.findByText(`root ${rootId.slice(-1)}`);
          fireEvent.keyDown(field(), { key: 'Enter' });
          if (text !== '' && !pending.has(rootId)) {
            await waitForSent(sent, count + 1);
            pending.set(rootId, sent.at(-1)!);
            expect(sent.at(-1)!.body).toBe(text);
          } else {
            await settle(10);
            expect(sent, log.join(' ')).toHaveLength(count);
          }
        } else if (action === 'answer' && pending.size > 0) {
          const [answered, one] = [...pending][random(pending.size)]!;
          const outcome = (['sent', 'sent', 'refused', 'lost'] as const)[random(4)]!;
          log.push(outcome);
          pending.delete(answered);
          one.answer(outcome);
          if (outcome === 'sent') {
            posted.get(answered)!.push(one.body);
            if (texts.get(answered) === one.body) texts.delete(answered);
          }
          await settle(10);
        } else if (action === 'end') {
          // The session ends, or the person leaves the channel. The page goes with it.
          view.unmount();
          if (random(2) === 0) {
            sessionStore.setState({ accessToken: undefined });
            sessionStore.setState({ accessToken: `token ${String(step)}` });
          } else dropDiscussionDrafts(CHANNEL);
          texts.clear();
          late.push(...pending.values());
          pending.clear();
          shown = { rootId, isReadable: true, view: await open(rootId) };
        } else if (action === 'late') {
          late.shift()?.answer(random(2) === 0 ? 'lost' : 'sent');
          await settle(10);
        } else if (action === 'access') {
          shown.isReadable = !isReadable;
          view.rerender(card(isReadable ? null : rootId));
        }
        const text = texts.get(shown.rootId) ?? '';
        if (shown.isReadable || text !== '') {
          await waitFor(() => {
            expect(field(), log.join(' ')).toHaveValue(text);
          });
        } else expect(screen.queryByRole('textbox'), log.join(' ')).toBeNull();
        const bodies = posted.get(shown.rootId)!;
        if (shown.isReadable) {
          await waitFor(() => {
            for (const body of bodies) {
              expect(screen.getAllByText(body, { ignore: 'textarea' }), log.join(' ')).toHaveLength(
                1,
              );
            }
          });
        } else {
          for (const body of bodies) {
            expect(screen.queryByText(body, { ignore: 'textarea' }), log.join(' ')).toBeNull();
          }
        }
      }
      // Lets go what still waits.
      for (const one of [...pending.values(), ...late]) one.answer('lost');
      await settle(5);
    },
    20_000,
  );
});
