import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { io } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TASK_UPDATED_EVENT, type TaskResponse, THREAD_REPLY_NEW_EVENT } from '@app/contracts';
import { useChannelAccessEvents } from '@/entities/channel';
import { useTaskRealtimeEvents } from '@/entities/task';
import { getSocket, PAGE_CONFIRM_LIMIT_MS, sessionStore } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { Conceal } from '@/shared/ui';
import { renderWithApi, resetReconnectsAround, startTestSession } from '@/shared/lib/testing';
import { dueAtToLocalInput } from '../model/due-input';
import { TaskDueField } from './task-due-field';
import { TaskView } from './task-view';

vi.mock('socket.io-client', () => ({ io: vi.fn() }));
(Element.prototype as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;

const id = (n: number) => `0198e99f-5b4d-7b3f-b58f-0e675c87${String(n).padStart(4, '0')}`;
const TASK = '/api/workspaces/team/projects/WEB/tasks/WEB-12';
const PROJECT = '/api/workspaces/team/projects/WEB';
const [CHANNEL, ROOT, ANN, BOB, TODO, DONE] = [id(1), id(2), id(3), id(4), id(5), id(6)];
const REPLIES = `/api/channels/${CHANNEL}/messages/${ROOT}/replies`;
const AT = '2026-12-10T10:00:00.000Z';
const ann = { id: ANN, name: 'Ann Author' };
const bob = { id: BOB, name: 'Bob Builder' };
const todo = { id: TODO, name: 'Backlog', category: 'TODO' };
const done = { id: DONE, name: 'Shipped', category: 'DONE' };

const message = (body: string, extra: object = {}) => ({
  id: ROOT,
  seq: '1',
  channelId: CHANNEL,
  authorId: ANN,
  clientMsgId: id(20),
  body,
  createdAt: AT,
  version: 1,
  editedAt: null,
  deletedAt: null,
  deletedByModerator: false,
  ...extra,
});
const replyOf = (n: number, body: string) =>
  message(body, { id: id(30 + n), clientMsgId: id(50 + n), parentId: ROOT, threadSeq: n });
const image = {
  id: id(70),
  uploaderId: ANN,
  name: 'old-plan.png',
  size: 2048,
  mime: 'image/png',
  status: 'READY',
  width: 10,
  height: 10,
  createdAt: AT,
};
const firstTask = {
  id: id(7),
  key: 'WEB-12',
  number: 12,
  title: 'Old title',
  description: 'Old description',
  status: 'TODO',
  column: todo,
  author: ann,
  assignee: ann,
  version: 1,
  createdAt: AT,
  priority: 'MEDIUM',
  dueAt: null as string | null,
  blockedReason: 'Old reason' as string | null,
  checklist: [{ id: id(8), text: 'Old item', done: false, position: 'a0' }],
  files: [image],
  sourceMessage: {
    messageId: ROOT,
    channelId: CHANNEL,
    authorName: 'Ann',
    preview: 'Old source',
    deleted: false,
    channelReadable: true,
  },
  thread: { readable: true, rootId: ROOT, channelId: CHANNEL },
};
const firstPull = {
  id: id(9),
  number: 7,
  title: 'Old pull',
  url: 'https://github.com/a/b/pull/7',
  state: 'OPEN',
  draft: false,
  repository: 'a/b',
  author: 'ann',
  headRef: 'x',
  checks: null,
  review: null,
  drives: true,
  manual: true,
  source: 'MANUAL',
};

type Part = 'task' | 'thread' | 'linked' | 'pulls';
type Mode = 'good' | 'broken' | 'unreachable' | 'refused' | 'held';
type Handler = (...args: unknown[]) => void;
interface Sent {
  name: string;
  body: unknown;
}

const PARTS: readonly Part[] = ['task', 'thread', 'linked', 'pulls'];
const SHOWN: Record<Part, string> = {
  task: 'Old title',
  thread: 'Old reply',
  linked: 'Old linked',
  pulls: 'Old pull',
};
const all = (mode: Mode): Record<Part, Mode> => ({
  task: mode,
  thread: mode,
  linked: mode,
  pulls: mode,
});

let modes: Record<Part, Mode>;
/** How many reads have been asked for, and how many of them nobody has given up or answered. */
let reads: Record<Part, number>;
let running: Record<Part, number>;
/** Whether a read asked after the last reconnect has succeeded. */
let confirmed: Record<Part, boolean>;
let connects: number;
/** What the last good answer said of the task. */
let served: string;
let held: (() => void)[];
let task: typeof firstTask;
let replies: ReturnType<typeof replyOf>[];
/** What the api was asked to change, and what holds its answers. */
let sent: Sent[];
/** The deadlines the api has taken from the person. */
let stored: string[];
let rootImages: object[];
let holdSaves: Promise<unknown> | undefined;
let failSaves: boolean;
let transport: ReturnType<typeof fakeTransport>;
let style: HTMLStyleElement;

function fakeTransport() {
  const listeners = new Map<string, Set<Handler>>();
  const on = (event: string, listener: Handler) => {
    listeners.set(event, (listeners.get(event) ?? new Set()).add(listener));
  };
  const off = (event: string, listener: Handler) => {
    listeners.get(event)?.delete(listener);
  };
  return {
    on,
    off,
    io: { on: vi.fn(), off: vi.fn() },
    connected: false,
    active: true,
    connect: vi.fn(),
    disconnect: vi.fn(),
    emit: vi.fn(),
    hear: (event: string, payload?: unknown) => {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(payload);
    },
  };
}

resetReconnectsAround();

beforeEach(() => {
  // jsdom loads no Tailwind, and what is hidden is the whole point here.
  style = document.createElement('style');
  style.textContent = '.invisible { visibility: hidden } .visible { visibility: visible }';
  document.head.append(style);
  startTestSession();
  transport = fakeTransport();
  vi.mocked(io).mockImplementation((() => transport) as unknown as typeof io);
  modes = all('good');
  reads = { task: 0, thread: 0, linked: 0, pulls: 0 };
  running = { task: 0, thread: 0, linked: 0, pulls: 0 };
  confirmed = { task: true, thread: true, linked: true, pulls: true };
  connects = 0;
  served = '';
  held = [];
  task = structuredClone(firstTask);
  replies = [replyOf(1, 'Old reply')];
  sent = [];
  stored = [];
  rootImages = [];
  holdSaves = undefined;
  failSaves = false;

  const read = (part: Part, body: () => object) =>
    async function answer({ request }: { request: Request }) {
      reads[part] += 1;
      running[part] += 1;
      const askedAt = connects;
      const { signal } = request;
      // Once: given up or answered.
      const answered = new AbortController();
      const end = () => {
        running[part] -= 1;
        answered.abort();
      };
      signal.addEventListener('abort', end, { signal: answered.signal });
      if (modes[part] === 'held') await new Promise<void>((resolve) => held.push(resolve));
      const mode = modes[part];
      const isGivenUp = signal.aborted;
      if (!isGivenUp) end();
      if (mode === 'broken') return HttpResponse.json(null, { status: 503 });
      if (mode === 'unreachable') return HttpResponse.error();
      if (mode === 'refused') {
        return HttpResponse.json({ code: 'task.not_found', message: 'gone' }, { status: 404 });
      }
      if (askedAt === connects && !isGivenUp) confirmed[part] = true;
      if (part === 'task' && !isGivenUp) served = task.description;
      return HttpResponse.json(body());
    };
  const save = (name: string, apply: (body: Record<string, unknown>) => object | null) =>
    async function answer({ request }: { request: Request }) {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      sent.push({ name, body });
      await holdSaves;
      if (failSaves) return HttpResponse.json(null, { status: 503 });
      if (name === 'task' && body.version !== task.version) {
        // It brings the task, which the card takes over.
        served = task.description;
        return HttpResponse.json(
          {
            statusCode: 409,
            code: 'task.version_conflict',
            message: 'The task has been changed by someone else',
            error: 'Conflict',
            task,
          },
          { status: 409 },
        );
      }
      const answered = apply(body);
      return answered === null
        ? new HttpResponse(null, { status: 204 })
        : HttpResponse.json(answered);
    };
  server.use(
    http.get(
      `*${TASK}`,
      read('task', () => task),
    ),
    http.get(
      `*${REPLIES}`,
      read('thread', () => ({
        root: message('Root text', { attachments: rootImages }),
        replies,
        hasMore: false,
      })),
    ),
    http.get(
      `*${TASK}/linked-messages`,
      read('linked', () => [
        {
          messageId: id(10),
          channelId: CHANNEL,
          authorName: 'Ann',
          preview: 'Old linked',
          deleted: false,
        },
      ]),
    ),
    http.get(
      `*${TASK}/pull-requests`,
      read('pulls', () => ({
        canLink: true,
        pullRequests: [firstPull],
      })),
    ),
    http.get(`*${TASK}/events`, () => HttpResponse.json({ events: [], nextCursor: null })),
    http.get(`*${TASK}/decisions`, () => HttpResponse.json([])),
    http.get(`*${PROJECT}/columns`, () => HttpResponse.json([todo, done])),
    http.get(`*${PROJECT}/assignees`, () => HttpResponse.json([ann, bob])),
    http.get('*/api/workspaces/team/members', () =>
      HttpResponse.json([{ userId: ANN, name: 'Ann Author', role: 'MEMBER' }]),
    ),
    http.post('*/api/files/sign', () =>
      HttpResponse.json({
        files: [
          {
            id: image.id,
            status: 'signed',
            url: 'https://files.example.test/original',
            thumbUrl: 'https://files.example.test/thumb',
            previewUrl: 'https://files.example.test/preview',
          },
        ],
        expiresAt: '2026-12-10T10:10:00.000Z',
      }),
    ),
    http.get('*/api/auth/me', () =>
      HttpResponse.json({ id: id(11), name: 'Me', email: 'me@example.com' }),
    ),
    http.patch(
      `*${TASK}`,
      save('task', (change) => {
        task = { ...task, ...change, version: task.version + 1 };
        if (typeof change.dueAt === 'string') stored.push(change.dueAt);
        return task;
      }),
    ),
    http.post(
      `*${TASK}/checklist`,
      save('item', ({ text }) => {
        const item = { id: id(12), text: String(text), done: false, position: 'a1' };
        task = { ...task, checklist: [...task.checklist, item] };
        return item;
      }),
    ),
    http.patch(
      `*${TASK}/checklist/:item`,
      save('mark', ({ done: isDone }) => {
        const item = { ...task.checklist[0]!, done: isDone === true };
        task = { ...task, checklist: [item] };
        return item;
      }),
    ),
    http.put(
      `*${TASK}/pull-requests`,
      save('pull', () => firstPull),
    ),
    http.post(
      `*${TASK}/files`,
      save('attach', ({ fileId }) => {
        const file = { ...image, id: String(fileId), name: 'my-notes.txt', mime: 'text/plain' };
        task = { ...task, files: [...task.files, file] };
        return file;
      }),
    ),
    http.delete(
      `*${TASK}/files/:file`,
      save('detach', () => {
        task = { ...task, files: [] };
        return null;
      }),
    ),
    http.delete(
      `*${TASK}/pull-requests/:pull`,
      save('unlink', () => null),
    ),
    http.post(
      `*${REPLIES}`,
      save('reply', ({ body, clientMsgId }) => {
        const reply = { ...replyOf(replies.length + 1, String(body)), clientMsgId };
        replies = [...replies, reply as (typeof replies)[number]];
        return reply;
      }),
    ),
  );
});

afterEach(() => {
  style.remove();
  vi.useRealTimers();
});

function Page() {
  useChannelAccessEvents();
  useTaskRealtimeEvents();
  return <TaskView workspaceSlug="team" projectKey="WEB" taskKey="WEB-12" />;
}

const wait = (ms: number) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

async function open() {
  getSocket();
  sessionStore.setState({ accessToken: 'token' });
  const { queryClient } = renderWithApi(<Page />);
  // The next macrotask too: a read that was given up is asked for again there.
  const settled = async () => {
    await wait(5);
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    await wait(5);
  };
  const connect = () => {
    connects += 1;
    for (const part of PARTS) confirmed[part] = false;
    act(() => {
      transport.connected = true;
      transport.hear('connect');
    });
  };
  connect();
  for (const part of PARTS) await screen.findByText(SHOWN[part], {}, { timeout: 4000 });
  await settled();
  const release = () => {
    for (const go of held.splice(0)) go();
  };
  return {
    queryClient,
    settled,
    release,
    user: userEvent.setup(),
    reconnect: () => {
      act(() => {
        transport.connected = false;
        transport.hear('disconnect', 'transport close');
      });
      connect();
    },
    hear: (event: string, payload: unknown) => {
      act(() => {
        transport.hear(event, payload);
      });
    },
  };
}

type Opened = Awaited<ReturnType<typeof open>>;

/** Not `toBeVisible`: that one does not know that `visible` shows a part of what is hidden. */
function isInView(element: Element): boolean {
  for (let now: Element | null = element; now; now = now.parentElement) {
    if (getComputedStyle(now).display === 'none') return false;
  }
  return getComputedStyle(element).visibility !== 'hidden';
}

/** Whether the text is in view somewhere, as text or in a field. */
const sees = (text: string) =>
  [
    ...screen.queryAllByText(text, { exact: false }),
    ...screen.queryAllByDisplayValue(text, { exact: false }),
  ].some(isInView);

const cardNotice = () =>
  within(screen.getByRole('article', { name: 'WEB-12' })).queryAllByTestId('unconfirmed-notice')[0];
const retryIn = (notice: HTMLElement) => within(notice).getByRole('button', { name: 'Retry' });
const taskUpdated = () => ({
  workspaceSlug: 'team',
  version: task.version,
  task: {
    id: task.id,
    key: task.key,
    projectKey: 'WEB',
    title: task.title,
    status: task.status,
  },
});

/** Everything that is shown goes: the api has no answer since a reconnect. */
async function hideAll(page: Opened, mode: Mode = 'broken') {
  modes = all(mode);
  page.reconnect();
  await page.settled();
  for (const part of PARTS) expect(sees(SHOWN[part]), part).toBe(false);
}

/** The api answers again, and the person presses Retry on the card. */
async function bringBack(page: Opened) {
  modes = all('good');
  await page.user.click(retryIn(cardNotice()!));
  await page.settled();
  expect(screen.queryByTestId('unconfirmed-notice')).not.toBeInTheDocument();
}

describe('the task card after a reconnect (UL-1123)', () => {
  it('changes nothing while it is read again, once, and after a good answer', async () => {
    const page = await open();
    const before = { ...reads };
    modes = all('held');
    page.reconnect();
    await waitFor(() => {
      expect(held).toHaveLength(4);
    });
    for (const part of PARTS) expect(sees(SHOWN[part]), part).toBe(true);
    expect(screen.queryByTestId('unconfirmed-notice')).not.toBeInTheDocument();
    modes = all('good');
    page.release();
    await page.settled();
    for (const part of PARTS) {
      expect(sees(SHOWN[part]), part).toBe(true);
      expect(reads[part], part).toBe(before[part] + 1);
    }
  }, 15_000);

  it.each(
    PARTS.flatMap((part) =>
      (['broken', 'unreachable'] as const).map((mode) => [part, mode] as const),
    ),
  )(
    'hides the old data when the reread of the %s fails (%s), until one succeeds',
    async (part, mode) => {
      const page = await open();
      modes[part] = mode;
      page.reconnect();
      await page.settled();
      const shown = PARTS.filter((one) => sees(SHOWN[one]));
      // The discussion goes with its card.
      expect(shown).toEqual(
        PARTS.filter((one) => one !== part && !(part === 'task' && one === 'thread')),
      );
      for (const text of [
        'Old description',
        'Ann Author',
        'Old reason',
        'Old item',
        'Old source',
      ]) {
        if (part === 'task') expect(sees(text), text).toBe(false);
      }
      expect(screen.getAllByTestId('unconfirmed-notice')).toHaveLength(1);
      const notice = screen.getByTestId('unconfirmed-notice');
      expect(notice).toHaveTextContent(/Couldn’t load/);
      const before = { ...reads };
      await wait(300);
      // Nothing asks by itself.
      expect(reads).toEqual(before);

      modes[part] = 'good';
      await page.user.click(retryIn(notice));
      await page.settled();
      for (const one of PARTS) expect(sees(SHOWN[one]), one).toBe(true);
      // Only what is not confirmed is asked for.
      expect(reads).toEqual({ ...before, [part]: before[part] + 1 });
      // Retry has gone with the notice: the focus stays at that place.
      expect(document.body).not.toHaveFocus();
    },
    15_000,
  );

  it('hides what nobody has confirmed within the limit', async () => {
    const page = await open();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    modes = all('held');
    page.reconnect();
    await act(() => vi.advanceTimersByTimeAsync(PAGE_CONFIRM_LIMIT_MS - 1500));
    for (const part of PARTS) expect(sees(SHOWN[part]), part).toBe(true);
    const before = { ...reads };
    await act(() => vi.advanceTimersByTimeAsync(1600));
    for (const part of PARTS) expect(sees(SHOWN[part]), part).toBe(false);
    expect(cardNotice()).toHaveTextContent('Loading the task');
    // The reads on their way go on.
    expect(reads).toEqual(before);
    vi.useRealTimers();
    modes = all('good');
    page.release();
    await page.settled();
    for (const part of PARTS) expect(sees(SHOWN[part]), part).toBe(true);
  }, 20_000);

  it('leaves one read of each part running after eight quick presses of Retry', async () => {
    const page = await open();
    await hideAll(page);
    modes = all('held');
    const before = { ...reads };
    const retry = retryIn(cardNotice()!);
    for (let press = 0; press < 8; press += 1) fireEvent.click(retry);
    await waitFor(() => {
      expect(running).toEqual({ task: 1, thread: 1, linked: 1, pulls: 1 });
    });
    await wait(50);
    expect(running).toEqual({ task: 1, thread: 1, linked: 1, pulls: 1 });
    for (const part of PARTS) expect(reads[part] - before[part], part).toBeLessThanOrEqual(8);
    // Chromium takes the focus from a disabled button, jsdom does not.
    expect(retry).toBeEnabled();
    const asked = { ...reads };
    modes = all('good');
    page.release();
    await page.settled();
    for (const part of PARTS) expect(sees(SHOWN[part]), part).toBe(true);
    expect(reads).toEqual(asked);
  }, 15_000);

  it('shows what live events have told of meanwhile, right after the good read', async () => {
    const page = await open();
    await hideAll(page);
    task = { ...task, version: 2, title: 'New title', status: 'DONE', column: done, assignee: bob };
    page.hear(TASK_UPDATED_EVENT, taskUpdated());
    const reply = replyOf(2, 'Said meanwhile');
    replies = [...replies, reply];
    page.hear(THREAD_REPLY_NEW_EVENT, { reply });
    await page.settled();
    for (const text of ['Old title', 'New title', 'Old reply', 'Said meanwhile', 'Bob Builder']) {
      expect(sees(text), text).toBe(false);
    }
    await bringBack(page);
    expect(sees('New title')).toBe(true);
    expect(sees('Old title')).toBe(false);
    expect(screen.getByRole('button', { name: 'Status' })).toHaveTextContent('Shipped');
    expect(screen.getByRole('button', { name: 'Assignee' })).toHaveTextContent('Bob Builder');
    expect(screen.getAllByText('Said meanwhile')).toHaveLength(1);
  }, 15_000);

  it('a refusal stays one, and a later failure brings nothing back', async () => {
    const page = await open();
    await hideAll(page);
    modes = all('refused');
    await page.user.click(retryIn(cardNotice()!));
    await screen.findByRole('heading', { name: 'Task not found' });
    modes = all('broken');
    page.reconnect();
    await page.settled();
    expect(document.body.innerHTML).not.toContain('Old ');
  }, 15_000);
});

describe('what the person has typed on a hidden task card (UL-1123)', () => {
  it('stays, with the focus and the selection, and is not saved before a good read', async () => {
    const page = await open();
    await page.user.click(screen.getByRole('button', { name: 'Edit title' }));
    const field = screen.getByRole<HTMLInputElement>('textbox', { name: 'Task title' });
    await page.user.clear(field);
    await page.user.type(field, 'My own words');
    field.setSelectionRange(3, 6);
    await hideAll(page);
    expect(isInView(field)).toBe(true);
    expect(field).toHaveFocus();
    expect([field.value, field.selectionStart, field.selectionEnd]).toEqual(['My own words', 3, 6]);
    expect(cardNotice()).toHaveTextContent('You can save once the page has loaded again');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    await page.user.keyboard('{Enter}');
    await wait(100);
    expect(sent).toEqual([]);
    expect(isInView(field)).toBe(true);

    await bringBack(page);
    expect(screen.getByRole('textbox', { name: 'Task title' })).toBe(field);
    await page.user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(sent).toEqual([
        {
          name: 'task',
          body: { version: 1, title: expect.stringContaining('own words') as string },
        },
      ]);
    });
  }, 15_000);

  it('an editor nobody has typed in goes with the old value it holds', async () => {
    const page = await open();
    await page.user.click(screen.getByRole('button', { name: 'Edit description' }));
    await hideAll(page);
    expect(sees('Old description')).toBe(false);
    await bringBack(page);
    expect(screen.getByRole('textbox', { name: 'Task description' })).toBeVisible();
  }, 15_000);

  it.each([
    ['the title', 'Edit title', 'Task title', '{Enter}'],
    ['the reason', 'Edit reason', /waiting for/, ''],
  ])(
    'the text of a failed save of %s stays in view in its editor, opened again',
    async (_what, edit, name, enter) => {
      const page = await open();
      failSaves = true;
      await page.user.click(screen.getByRole('button', { name: edit }));
      await page.user.clear(screen.getByRole('textbox', { name }));
      await page.user.type(screen.getByRole('textbox', { name }), `Words of mine${enter}`);
      if (enter === '') await page.user.click(screen.getByRole('button', { name: 'Save' }));
      await screen.findByText(/Your version: “Words of mine/);
      await page.settled();
      await page.user.click(screen.getByRole('button', { name: edit }));
      const field = screen.getByRole('textbox', { name });
      await hideAll(page);
      expect(isInView(field)).toBe(true);
      expect(field).toHaveValue('Words of mine');
    },
    15_000,
  );

  it('the field of a new checklist item stays when its text is cleared to type another', async () => {
    const page = await open();
    const item = screen.getByRole('textbox', { name: 'New checklist item' });
    await page.user.type(item, 'My item');
    await hideAll(page);
    await page.user.clear(item);
    expect(isInView(item)).toBe(true);
    await page.user.type(item, 'Another');
    expect(item).toHaveValue('Another');
    await bringBack(page);
    await page.user.type(item, '{Enter}');
    await page.settled();
    expect(sent).toHaveLength(1);
    // Sent, so there is nothing of the person's in it.
    await hideAll(page);
    expect(isInView(item)).toBe(false);
  }, 15_000);

  it('an open image of the discussion closes when only the card is not confirmed', async () => {
    rootImages = [{ ...image, fileId: image.id, name: 'root.png' }];
    const page = await open();
    await page.user.click(await screen.findByRole('button', { name: /root\.png/ }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    modes.task = 'broken';
    page.reconnect();
    await page.settled();
    expect(confirmed.thread).toBe(true);
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
  }, 15_000);

  it('a new checklist item and a reply wait', async () => {
    const page = await open();
    const item = screen.getByRole('textbox', { name: 'New checklist item' });
    const reply = screen.getByRole('textbox', { name: 'Reply to the discussion' });
    await page.user.type(item, 'My item');
    await page.user.type(reply, 'My reply');
    await hideAll(page);
    expect(isInView(item)).toBe(true);
    expect(isInView(reply)).toBe(true);
    await page.user.click(item);
    await page.user.keyboard('{Enter}');
    await page.user.click(reply);
    await page.user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    // Enter stops at the disabled button; the form must hold by itself too.
    fireEvent.submit(item.closest('form')!);
    await wait(100);
    expect(sent).toEqual([]);
    expect(item).toHaveValue('My item');
    expect(reply).toHaveValue('My reply');

    await bringBack(page);
    await page.user.click(reply);
    await page.user.keyboard('{Enter}');
    await page.user.click(item);
    await page.user.keyboard('{Enter}');
    await page.settled();
    expect(sent.map(({ name }) => name).sort()).toEqual(['item', 'reply']);
    expect(sees('My item')).toBe(true);
    expect(sees('My reply')).toBe(true);
  }, 15_000);

  it('a reply waits also when only the card is not confirmed, with one notice for both', async () => {
    const page = await open();
    const reply = screen.getByRole('textbox', { name: 'Reply to the discussion' });
    const discussion = within(screen.getByRole('region', { name: 'Discussion' }));
    await page.user.type(reply, 'My reply');
    modes.task = 'broken';
    page.reconnect();
    await page.settled();
    expect(confirmed.thread).toBe(true);
    await page.user.click(reply);
    await page.user.keyboard('{Enter}');
    await wait(100);
    expect(sent).toEqual([]);
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    modes.thread = 'broken';
    page.reconnect();
    await page.settled();
    expect(discussion.queryByTestId('unconfirmed-notice')).not.toBeInTheDocument();
  }, 15_000);

  it('what is not confirmed offers no link and no button of its own', async () => {
    const page = await open();
    const discussion = within(screen.getByRole('region', { name: 'Discussion' }));
    const link = screen.getByRole('button', { name: 'Link a pull request' });
    const linked = within(screen.getByRole('region', { name: 'Linked messages' }));
    expect(discussion.getByRole('link', { name: 'Open in the channel' })).toBeInTheDocument();
    expect(isInView(link)).toBe(true);
    modes = { ...all('broken'), task: 'good' };
    page.reconnect();
    await page.settled();
    expect(discussion.queryByRole('link', { name: 'Open in the channel' })).not.toBeInTheDocument();
    expect(isInView(link)).toBe(false);
    // The list keeps its place: the block of a failed first read does not take it.
    expect(linked.getByText('Old linked')).toBeInTheDocument();
    expect(linked.getAllByRole('button', { name: 'Retry', hidden: true })).toHaveLength(1);
  }, 15_000);

  it('a file that is being prepared is not asked about on a hidden card', async () => {
    task = { ...task, files: [{ ...image, status: 'PENDING' }] };
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'], shouldAdvanceTime: true });
    const page = await open();
    const before = reads.task;
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    await page.settled();
    expect(reads.task).toBeGreaterThan(before);
    await hideAll(page);
    const hidden = reads.task;
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    await page.settled();
    expect(reads.task).toBe(hidden);
  }, 15_000);

  it('a reply waits also when only the thread is not confirmed, and the card says nothing', async () => {
    const page = await open();
    await page.user.type(
      screen.getByRole('textbox', { name: 'Reply to the discussion' }),
      'My reply',
    );
    modes.thread = 'broken';
    page.reconnect();
    await page.settled();
    expect(sees('Old title')).toBe(true);
    const discussion = screen.getByRole('region', { name: 'Discussion' });
    expect(within(discussion).getByTestId('unconfirmed-notice')).toHaveTextContent(
      'You can send once the page has loaded again',
    );
    expect(within(discussion).getByRole('button', { name: 'Send' })).toBeDisabled();
    await page.user.click(screen.getByRole('textbox', { name: 'Reply to the discussion' }));
    await page.user.keyboard('{Enter}');
    await wait(100);
    expect(sent).toEqual([]);
  }, 15_000);

  const MINE = '2027-01-15T10:00';
  const mine = new Date(2027, 0, 15, 10).toISOString();
  const theirs = '2027-03-03T10:00:00.000Z';
  const dueField = () => screen.getByLabelText<HTMLInputElement>('Due');
  /** With the real focus, which `Conceal` gives back with the card. */
  const typeDate = (value: string) => {
    act(() => {
      dueField().focus();
    });
    fireEvent.change(dueField(), { target: { value } });
  };
  const leave = () => {
    act(() => {
      dueField().blur();
    });
  };
  const returns = {
    'on Retry': bringBack,
    'on a reconnect': async (page: Opened) => {
      modes = all('good');
      page.reconnect();
      await page.settled();
    },
  };

  it.each(Object.entries(returns))(
    'a date that was left meanwhile is saved once, after the good read, %s',
    async (_how, comeBack) => {
      const page = await open();
      typeDate(MINE);
      await hideAll(page);
      expect(isInView(dueField())).toBe(true);
      expect(dueField()).toHaveFocus();
      leave();
      await wait(100);
      expect(sent).toEqual([]);
      expect(dueField()).toHaveValue(MINE);
      await comeBack(page);
      await page.settled();
      expect(sent).toEqual([{ name: 'task', body: { version: 1, dueAt: mine } }]);
      expect(task.dueAt).toBe(mine);
    },
    15_000,
  );

  it.each(Object.entries(returns))(
    'a date that was left is kept as a conflict when a colleague has set another, %s',
    async (_how, comeBack) => {
      const page = await open();
      typeDate(MINE);
      await hideAll(page);
      leave();
      task = { ...task, version: 2, dueAt: theirs };
      await comeBack(page);
      await page.settled();
      expect(task.dueAt).toBe(theirs);
      expect(await screen.findByText(/Your version: “.*15/)).toBeInTheDocument();
      expect(sent).toHaveLength(1);
    },
    15_000,
  );

  it('a date that was left is saved over a colleague’s change of something else', async () => {
    const page = await open();
    typeDate(MINE);
    await hideAll(page);
    leave();
    task = { ...task, version: 2, title: 'Their title' };
    await bringBack(page);
    await waitFor(() => {
      expect(task).toMatchObject({ title: 'Their title', dueAt: mine });
    });
    await page.settled();
    expect(dueField()).toHaveValue(MINE);
    expect(screen.queryByText(/Your version/)).not.toBeInTheDocument();
  }, 15_000);

  it('a date whose field was never left stays over a colleague’s, and then is a conflict', async () => {
    const page = await open();
    typeDate(MINE);
    await hideAll(page);
    task = { ...task, version: 2, dueAt: theirs };
    modes = all('good');
    page.reconnect();
    await page.settled();
    expect(dueField()).toHaveFocus();
    expect(dueField()).toHaveValue(MINE);
    expect(sent).toEqual([]);
    // Going on does not make the colleague's date the one it was started from.
    fireEvent.change(dueField(), { target: { value: '2027-01-16T10:00' } });
    leave();
    expect(await screen.findByText(/Your version: “.*16/)).toBeInTheDocument();
    expect(task.dueAt).toBe(theirs);
  }, 15_000);

  it('a date typed back to what it was is no change of a colleague’s', async () => {
    const page = await open();
    typeDate(MINE);
    fireEvent.change(dueField(), { target: { value: '' } });
    await hideAll(page);
    task = { ...task, version: 2, dueAt: theirs };
    modes = all('good');
    page.reconnect();
    await page.settled();
    leave();
    await wait(100);
    expect(sent).toEqual([]);
    expect(dueField()).not.toHaveValue('');
  }, 15_000);

  it.each(['types on', 'comes back to the field'])(
    'a date is not saved at the return when the person %s after Enter',
    async (what) => {
      const page = await open();
      typeDate(MINE);
      await hideAll(page);
      fireEvent.keyDown(dueField(), { key: 'Enter' });
      const half = what === 'types on' ? '2002-01-15T10:00' : MINE;
      if (what === 'types on') fireEvent.change(dueField(), { target: { value: half } });
      else {
        leave();
        act(() => {
          dueField().focus();
        });
      }
      modes = all('good');
      page.reconnect();
      await page.settled();
      await wait(100);
      expect(sent).toEqual([]);
      expect(dueField()).toHaveValue(half);
    },
    15_000,
  );

  it('the answer of an own save does not put a colleague’s date over the typed one', async () => {
    const page = await open();
    let go!: () => void;
    holdSaves = new Promise<void>((resolve) => {
      go = resolve;
    });
    await page.user.click(screen.getByRole('button', { name: 'Edit title' }));
    await page.user.type(screen.getByRole('textbox', { name: 'Task title' }), ' of mine{Enter}');
    await waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    typeDate(MINE);
    await hideAll(page);
    task = { ...task, version: 5, dueAt: theirs };
    holdSaves = undefined;
    go();
    await page.settled();
    expect(task.title).toBe('Old title of mine');
    expect(dueField()).toHaveValue(MINE);
  }, 15_000);

  it('a date that was left is not saved for the next person', async () => {
    const page = await open();
    const due = screen.getByLabelText('Due');
    fireEvent.change(due, { target: { value: '2027-01-15T10:00' } });
    await hideAll(page);
    fireEvent.blur(due);
    act(() => {
      sessionStore.setState({ accessToken: undefined });
    });
    await wait(50);
    expect(sent).toEqual([]);
  }, 15_000);

  it.each([
    ['the same person and task', 'person', id(7), 1],
    ['another task', 'person', id(99), 0],
    ['another person', 'next', id(7), 0],
  ])('a date left on a hidden card is for %s only', async (_who, token, taskId, times) => {
    sessionStore.setState({ accessToken: 'person' });
    const onChange = vi.fn();
    const view = (isConcealed: boolean, shownId: string) => (
      <Conceal isConcealed={isConcealed}>
        <TaskDueField
          task={{ ...task, id: shownId } as unknown as TaskResponse}
          disabled={false}
          baseOf={() => ({ version: 1, value: null })}
          onChange={onChange}
        />
      </Conceal>
    );
    const { rerender } = renderWithApi(view(true, id(7)));
    const due = screen.getByLabelText('Due');
    fireEvent.change(due, { target: { value: '2027-01-15T10:00' } });
    fireEvent.blur(due);
    expect(onChange).not.toHaveBeenCalled();
    if (token === 'next') {
      act(() => {
        sessionStore.setState({ accessToken: undefined });
        sessionStore.setState({ accessToken: token });
      });
    }
    rerender(view(false, taskId));
    await wait(5);
    expect(onChange).toHaveBeenCalledTimes(times);
    // Nor is it left in the field of the other one.
    expect(due).toHaveValue('');
  });

  it('a date that is cleared goes over the one the person saw, not a colleague’s', () => {
    const mineFirst = '2027-02-02T10:00:00.000Z';
    const onChange = vi.fn();
    const view = (dueAt: string, version: number) => (
      <TaskDueField
        task={{ ...task, dueAt } as unknown as TaskResponse}
        baseOf={() => ({ version, value: dueAt })}
        onChange={onChange}
      />
    );
    const { rerender } = renderWithApi(view(mineFirst, 1));
    typeDate('');
    rerender(view(theirs, 2));
    expect(dueField()).toHaveValue('');
    leave();
    expect(onChange).toHaveBeenCalledExactlyOnceWith(null, { version: 1, value: mineFirst });
  });

  it('a date that a colleague has set too is not sent, and the field follows the card', () => {
    const onChange = vi.fn();
    const view = (dueAt: string | null, version: number) => (
      <TaskDueField
        task={{ ...task, dueAt } as unknown as TaskResponse}
        baseOf={() => ({ version, value: dueAt })}
        onChange={onChange}
      />
    );
    const { rerender } = renderWithApi(view(null, 1));
    typeDate(MINE);
    rerender(view(mine, 2));
    leave();
    expect(onChange).not.toHaveBeenCalled();
    rerender(view(theirs, 3));
    expect(dueField()).toHaveValue(dueAtToLocalInput(theirs));
  });

  it('a typed date does not go over to another task', () => {
    const view = (shownId: string) => (
      <TaskDueField
        task={{ ...task, id: shownId } as unknown as TaskResponse}
        baseOf={() => ({ version: 1, value: null })}
        onChange={vi.fn()}
      />
    );
    const { rerender } = renderWithApi(view(id(7)));
    fireEvent.change(dueField(), { target: { value: MINE } });
    rerender(view(id(99)));
    expect(dueField()).toHaveValue('');
  });

  it('the window of the reason keeps what was typed and hides what was not', async () => {
    const page = await open();
    await page.user.click(screen.getByRole('button', { name: 'Edit reason' }));
    const field = screen.getByRole('textbox', { name: /waiting for/ });
    await hideAll(page);
    expect(isInView(field)).toBe(false);
    modes = all('good');
    page.reconnect();
    await page.settled();
    expect(isInView(field)).toBe(true);
    await page.user.type(field, ' and more');
    await hideAll(page);
    expect(isInView(field)).toBe(true);
    const window = within(screen.getByRole('dialog'));
    expect(window.getByRole('status')).toHaveTextContent('You can save once the page has loaded');
    expect(window.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.submit(field.closest('form')!);
    await wait(100);
    expect(sent).toEqual([]);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  }, 15_000);

  it('the windows of the pull requests stay open and wait', async () => {
    const page = await open();
    await page.user.click(screen.getByRole('button', { name: 'Link a pull request' }));
    const address = screen.getByRole('textbox', { name: /address/ });
    await page.user.type(address, 'https://github.com/a/b/pull/8');
    await hideAll(page);
    const window = within(screen.getByRole('dialog'));
    expect(isInView(address)).toBe(true);
    expect(window.getByRole('button', { name: 'Link' })).toBeDisabled();
    fireEvent.submit(address.closest('form')!);
    await wait(100);
    expect(sent).toEqual([]);
    modes = all('good');
    page.reconnect();
    await page.settled();
    await page.user.click(window.getByRole('button', { name: 'Cancel' }));

    await page.user.click(screen.getByRole('button', { name: /^Unlink pull request/ }));
    await screen.findByText(/Old pull.*WEB-12|WEB-12.*Old pull/);
    await hideAll(page);
    const unlink = within(screen.getByRole('dialog'));
    expect(unlink.getByRole('button', { name: 'Unlink' })).toBeDisabled();
  }, 15_000);

  it('a file whose upload ends meanwhile stays in view, and is attached after the good read', async () => {
    const page = await open();
    const file = { ...image, id: id(71), name: 'my-notes.txt', mime: 'text/plain' };
    const cors = { 'Access-Control-Allow-Origin': '*' };
    let complete!: () => void;
    const completed = new Promise<void>((resolve) => {
      complete = resolve;
    });
    server.use(
      http.post('*/api/files/upload-url', () =>
        HttpResponse.json(
          {
            file: { ...file, channelId: null, taskId: task.id, status: 'PENDING' },
            uploadUrl: 'https://files.example.test/bucket/key',
            uploadHeaders: { 'Content-Type': 'text/plain' },
            expiresAt: '2100-01-01T00:00:00.000Z',
          },
          { status: 201 },
        ),
      ),
      http.options('https://files.example.test/*', () => new HttpResponse(null, { headers: cors })),
      http.put('https://files.example.test/*', () => new HttpResponse(null, { headers: cors })),
      http.post('*/api/files/:file/complete', async () => {
        await completed;
        return HttpResponse.json({ ...file, channelId: null, taskId: task.id });
      }),
    );
    await page.user.upload(
      screen.getByLabelText('Attach files', { selector: 'input' }),
      new File(['x'], 'my-notes.txt', { type: 'text/plain' }),
    );
    await hideAll(page);
    complete();
    await wait(100);
    expect(sees('my-notes.txt')).toBe(true);
    expect(sent).toEqual([]);
    await bringBack(page);
    await waitFor(() => {
      expect(sent).toEqual([{ name: 'attach', body: { fileId: file.id } }]);
    });
  }, 15_000);

  it('an open menu and an open image close, and stay closed', async () => {
    const page = await open();
    await page.user.click(screen.getByRole('button', { name: 'Assignee' }));
    expect(screen.getByRole('option', { name: 'Bob Builder' })).toBeVisible();
    await hideAll(page);
    expect(screen.queryByRole('option')).not.toBeInTheDocument();
    await bringBack(page);
    expect(screen.queryByRole('option')).not.toBeInTheDocument();

    await page.user.click(screen.getByRole('button', { name: /^Open.*old-plan/ }));
    expect(screen.getByRole('dialog', { name: 'old-plan.png' })).toBeVisible();
    await hideAll(page);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await bringBack(page);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  }, 15_000);
});

describe('own changes around a reconnect of the task card (UL-1123)', () => {
  const holdAll = () => {
    let go!: () => void;
    holdSaves = new Promise<void>((resolve) => {
      go = resolve;
    });
    return () => {
      holdSaves = undefined;
      go();
    };
  };
  const retitle = async (page: Opened) => {
    await page.user.click(screen.getByRole('button', { name: 'Edit title' }));
    const field = screen.getByRole('textbox', { name: 'Task title' });
    await page.user.clear(field);
    await page.user.type(field, 'My own words{Enter}');
    await waitFor(() => {
      expect(sent).toHaveLength(1);
    });
  };

  it.each(['stored', 'failed'] as const)(
    'a title on its way is neither lost nor shown as saved (%s)',
    async (outcome) => {
      const page = await open();
      const go = holdAll();
      await retitle(page);
      await hideAll(page);
      expect(sees('My own words')).toBe(false);
      failSaves = outcome === 'failed';
      go();
      await page.settled();
      // The answer of a save is no read of the card.
      expect(sees('My own words')).toBe(false);
      expect(cardNotice()).toBeInTheDocument();
      await bringBack(page);
      const title = screen.getByRole('heading', { level: 1 });
      expect(title).toHaveTextContent(outcome === 'stored' ? 'My own words' : 'Old title');
      expect(sees('Your version: “My own words”')).toBe(outcome === 'failed');
      expect(sent).toHaveLength(1);
    },
    15_000,
  );

  it('a title on its way shows as not saved yet when the card comes back before its answer', async () => {
    const page = await open();
    const go = holdAll();
    await retitle(page);
    await hideAll(page);
    await bringBack(page);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('My own words');
    expect(sees('Saving…')).toBe(true);
    go();
    await page.settled();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('My own words');
    expect(sees('Saving…')).toBe(false);
  }, 15_000);

  it.each(['stored', 'failed'] as const)(
    'a checklist item on its way is neither lost nor shown as saved (%s)',
    async (outcome) => {
      const page = await open();
      const go = holdAll();
      await page.user.type(
        screen.getByRole('textbox', { name: 'New checklist item' }),
        'My item{Enter}',
      );
      await hideAll(page);
      failSaves = outcome === 'failed';
      go();
      await page.settled();
      expect(sees('My item')).toBe(false);
      await bringBack(page);
      expect(screen.queryAllByRole('checkbox', { name: 'My item' })).toHaveLength(
        outcome === 'stored' ? 1 : 0,
      );
      // The text of a failed one is in its message.
      expect(sees('My item')).toBe(true);
      expect(sent).toHaveLength(1);
    },
    15_000,
  );

  it.each([
    ['a checked item', 'Old item', 'checkbox'],
    ['a detached file', 'Detach old-plan.png', 'button'],
  ])(
    '%s gives the reread up, and is read after its answer, once',
    async (_what, name, role) => {
      const page = await open();
      const before = reads.task;
      const go = holdAll();
      modes.task = 'held';
      page.reconnect();
      await waitFor(() => {
        expect(reads.task).toBe(before + 1);
      });
      modes.task = 'good';
      const isDone = () => {
        const control = screen.queryByRole(role, { name });
        return role === 'checkbox' ? control?.ariaChecked === 'true' : control === null;
      };
      await page.user.click(screen.getByRole(role, { name }));
      await wait(50);
      // A read now would bring the card from before the change.
      expect(reads.task).toBe(before + 1);
      expect(isDone()).toBe(true);
      go();
      await page.settled();
      expect(reads.task).toBe(before + 2);
      expect(confirmed.task).toBe(true);
      expect(isDone()).toBe(true);
      expect(screen.queryByTestId('unconfirmed-notice')).not.toBeInTheDocument();
    },
    15_000,
  );
});

describe('an own change that gets no answer (UL-1123)', () => {
  it('does not hold up the reread once the card is hidden', async () => {
    const page = await open();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    let go!: () => void;
    holdSaves = new Promise<void>((resolve) => {
      go = resolve;
    });
    const before = reads.task;
    modes.task = 'held';
    page.reconnect();
    await act(() => vi.advanceTimersByTimeAsync(100));
    modes.task = 'good';
    fireEvent.click(screen.getByRole('checkbox', { name: 'Old item' }));
    await act(() => vi.advanceTimersByTimeAsync(PAGE_CONFIRM_LIMIT_MS - 1500));
    expect(reads.task).toBe(before + 1);
    await act(() => vi.advanceTimersByTimeAsync(1600));
    vi.useRealTimers();
    await page.settled();
    expect(reads.task).toBe(before + 2);
    expect(screen.queryByTestId('unconfirmed-notice')).not.toBeInTheDocument();
    holdSaves = undefined;
    go();
    await page.settled();
    expect(screen.getByRole('checkbox', { name: 'Old item' })).toBeChecked();
  }, 20_000);
});

/** Mulberry32: the same order of steps for the same seed. */
function random(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];

describe('the task card in any order of reconnects, failures, events and presses (UL-1123)', () => {
  it.each(SEEDS)(
    'shows only what a read has confirmed, and keeps the typed text (seed %i)',
    async (seed) => {
      const page = await open();
      const next = random(seed);
      const pick = <T,>(items: readonly T[]) => items[Math.floor(next() * items.length)]!;
      const field = screen.getByRole('textbox', { name: 'New checklist item' });
      let typed = 'x';
      let typedDate: string | undefined;
      /** In its field, stored by the api, or named as the person's own version. */
      const isDateKept = (date: string) =>
        screen.getByLabelText<HTMLInputElement>('Due').value === date ||
        stored.includes(new Date(date).toISOString()) ||
        new RegExp(`Your version: “[^”]*${date.slice(11).replace(/^0/, '')}`).test(
          document.body.textContent,
        );
      await page.user.type(field, typed);
      const steps: Record<string, () => void | Promise<void>> = {
        break: () => {
          modes[pick(PARTS)] = pick(['broken', 'unreachable'] as const);
        },
        mend: () => {
          modes[pick(PARTS)] = 'good';
        },
        mendAll: () => {
          modes = all('good');
        },
        reconnect: () => {
          page.reconnect();
        },
        retry: () => {
          const notices = screen.queryAllByTestId('unconfirmed-notice');
          if (notices.length > 0) fireEvent.click(retryIn(pick(notices)));
        },
        taskEvent: () => {
          const version = task.version + 1;
          task = { ...task, version, description: `Text ${String(version)}` };
          page.hear(TASK_UPDATED_EVENT, taskUpdated());
        },
        replyEvent: () => {
          const reply = replyOf(replies.length + 1, `Reply ${String(replies.length + 1)}`);
          replies = [...replies, reply];
          page.hear(THREAD_REPLY_NEW_EVENT, { reply });
        },
        type: async () => {
          typed += 'y';
          await page.user.type(field, 'y');
        },
        typeDate: () => {
          const due = screen.getByLabelText<HTMLInputElement>('Due');
          if (due.disabled || !isInView(due)) return;
          // The minutes tell which one it is.
          typedDate = `2027-01-15T07:${String(20 + log.length)}`;
          act(() => {
            due.focus();
          });
          fireEvent.change(due, { target: { value: typedDate } });
        },
        leaveDate: () => {
          act(() => {
            screen.getByLabelText('Due').blur();
          });
        },
        theirDate: () => {
          const version = task.version + 1;
          const dueAt = `2027-03-03T10:${String(20 + log.length)}:00.000Z`;
          task = { ...task, version, dueAt };
          page.hear(TASK_UPDATED_EVENT, taskUpdated());
        },
        mark: () => {
          const box = document.querySelector('[role="checkbox"]');
          if (confirmed.task && box) fireEvent.click(box);
        },
      };
      const log: string[] = [];
      for (let step = 0; step < 25; step += 1) {
        const name = pick(Object.keys(steps));
        log.push(name);
        await steps[name]!();
        // Some steps come while the reads of the one before are on their way.
        if (next() < 0.3) continue;
        await page.settled();
        // A save that is answered later reads the card again.
        await waitFor(() => {
          expect(page.queryClient.isMutating()).toBe(0);
        });
        await page.settled();
        const where = `seed ${String(seed)}: ${log.join(', ')}`;
        const mayShow: Record<Part, boolean> = {
          ...confirmed,
          thread: confirmed.thread && confirmed.task,
        };
        for (const part of PARTS)
          expect(sees(SHOWN[part]), `${part}, ${where}`).toBe(mayShow[part]);
        expect(isInView(field), where).toBe(true);
        expect(field, where).toHaveValue(typed);
        if (typedDate) expect(isDateKept(typedDate), `${typedDate}, ${where}`).toBe(true);
        if (confirmed.task) expect(sees(served), where).toBe(true);
        if (mayShow.thread) expect(sees(replies.at(-1)!.body), where).toBe(true);
        for (const part of PARTS) expect(running[part], `${part}, ${where}`).toBe(0);
      }
      modes = all('good');
      page.reconnect();
      await page.settled();
      for (const part of PARTS) expect(sees(SHOWN[part]), part).toBe(true);
      await steps.leaveDate!();
      await wait(100);
      await page.settled();
      const due = screen.getByLabelText<HTMLInputElement>('Due');
      // Nothing is left in the field that is not saved and does not say so.
      expect(due).toHaveValue(task.dueAt === null ? '' : dueAtToLocalInput(task.dueAt));
      if (typedDate) expect(isDateKept(typedDate), log.join(', ')).toBe(true);
    },
    30_000,
  );
});
