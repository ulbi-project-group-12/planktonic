import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiTaskDraft, CreateTaskRequest } from '@app/contracts';
import { applyChannelRemoved, subscribeToChannelAccess } from '@/entities/channel';
import { type AppSocket, getSocket, sessionStore } from '@/shared/api';
import { aiQuotaExhaustedMock, aiRequestMock } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import {
  holdAnswer,
  holdExitAnimation,
  leaveFromAnotherTab,
  renderWithApi,
  startTestSession,
} from '@/shared/lib/testing';
import { Toaster } from '@/shared/ui/toast';
import {
  acceptRequest,
  beginRequest,
  getThreadDrafts,
  openForm as openDrafts,
  resetThreadDrafts,
  withholdDrafts,
} from '../model/task-drafts-store';
import { SuggestTasks } from './suggest-tasks';

/** Access to the thread is lost while "Suggest tasks" has its drafts (UL-1075). */

const SLUG = 'team';
const CHANNEL = '0198e99f-5b4d-7b3f-b58f-0e675c876e01';
const OTHER_CHANNEL = '0198e99f-5b4d-7b3f-b58f-0e675c876e02';
const ROOT = '0198e99f-5b4d-7b3f-b58f-0e675c876ec1';
const REQUEST = '019a8f00-0000-7000-8000-000000000a0';
const ANN = { id: '0198e99f-5b4d-4b3f-b58f-0e675c876ea1', name: 'Ann' };
const TASKS = `/api/workspaces/${SLUG}/projects/WEB/tasks`;
const CLOSED = 'Task suggestions closed';

const refusal = (status: number, code: string) =>
  HttpResponse.json({ statusCode: status, code, message: code, error: 'Error' }, { status });
const secret = (n: number, assigneeId: string | null = null): AiTaskDraft => ({
  title: `Secret title ${String(n)}`,
  description: `Secret text\r\nof ${String(n)}`,
  assigneeId,
});
const TWO = [secret(1), secret(2)];
const taskOf = (key: string) => () =>
  HttpResponse.json({ key, title: 'x', status: 'TODO', version: 1 }, { status: 201 });

/** The api: every request for drafts is DONE at once, and is read as the api sees the access now. */
function useApi(drafts: AiTaskDraft[] = TWO) {
  const api = {
    isReadable: true,
    asked: [] as string[],
    reads: [] as string[],
    created: [] as string[],
    patched: [] as string[],
  };
  const answer = (id: string) => ({
    ...aiRequestMock('done'),
    id,
    kind: 'TASKS',
    result: api.isReadable
      ? { text: 'x', sufficient: true, citations: [], taskDrafts: drafts }
      : null,
  });
  server.use(
    http.get(`/api/workspaces/${SLUG}/projects/WEB/assignees`, () => HttpResponse.json([ANN])),
    http.post('/api/ai/requests', () => {
      const id = REQUEST + String(api.asked.length + 1);
      api.asked.push(id);
      return HttpResponse.json(answer(id), { status: 201 });
    }),
    http.get('/api/ai/requests/:id', ({ params }) => {
      api.reads.push(String(params.id));
      return HttpResponse.json(answer(String(params.id)));
    }),
    http.post(TASKS, async ({ request }) => {
      api.created.push(((await request.json()) as CreateTaskRequest).title);
      return taskOf(`WEB-${String(api.created.length)}`)();
    }),
    http.patch(`${TASKS}/:key`, ({ params }) => {
      api.patched.push(String(params.key));
      return HttpResponse.json({});
    }),
  );
  return api;
}

const onCreated = vi.fn();

function renderThread() {
  let set: (state: { isRefused?: boolean; isMounted?: boolean }) => void = () => undefined;
  function Page() {
    const ref = useRef<HTMLElement>(null);
    const [state, setState] = useState<Parameters<typeof set>[0]>({});
    set = setState;
    const { isRefused = false, isMounted = true } = state;
    return (
      <>
        <aside ref={ref} tabIndex={-1} aria-label="Thread">
          {isMounted ? (
            <SuggestTasks
              workspaceSlug={SLUG}
              channelId={CHANNEL}
              rootId={ROOT}
              projectKey="WEB"
              isOffered={!isRefused}
              isRefused={isRefused}
              shownTo={null}
              onCreated={onCreated}
              onClosed={() => ref.current?.focus()}
            />
          ) : null}
        </aside>
        <Toaster />
      </>
    );
  }
  const view = renderWithApi(<Page />);
  const listeners = new Map<string, (payload: unknown) => void>();
  const stop = subscribeToChannelAccess(view.queryClient, {
    connected: false,
    on: (event: string, listener: (payload: unknown) => void) => listeners.set(event, listener),
    off: () => undefined,
  } as unknown as Pick<AppSocket, 'on' | 'off' | 'connected'>);
  stops.push(stop);
  return {
    ...view,
    emit: (event: string, payload: unknown) => {
      act(() => listeners.get(event)?.(payload));
    },
    set: (state: Parameters<typeof set>[0]) => {
      act(() => {
        set(state);
      });
    },
  };
}
type View = ReturnType<typeof renderThread>;
const stops: (() => void)[] = [];

const AT = '2026-12-29T10:00:00.000Z';
const removedFrom = (projectKey: string, workspaceSlug = SLUG) => ({
  workspaceSlug,
  projectKey,
  removedAt: AT,
});
const loseChannel = ({ emit }: View) => {
  emit('channel:removed', { channelIds: [CHANNEL] });
};
const loseProject = ({ emit }: View) => {
  emit('project:removed', removedFrom('WEB'));
};

const open = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Suggest tasks' }));
};
const dialog = () => screen.queryByRole('dialog');
const row = (number: number) => screen.getByRole('group', { name: `Task ${String(number)}` });
const field = (number: number, name: 'Title' | 'Description') =>
  within(row(number)).getByLabelText<HTMLInputElement>(name);
const type = (number: number, name: 'Title' | 'Description', value: string) => {
  fireEvent.change(field(number, name), { target: { value } });
};
const close = () => {
  fireEvent.click(within(screen.getByRole('dialog')).getAllByRole('button', { name: 'Close' })[0]!);
  expect(dialog()).not.toBeInTheDocument();
};
const press = (name: string) => {
  fireEvent.click(screen.getByRole('button', { name }));
};
async function openForm() {
  open();
  await waitFor(() => {
    expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled();
  });
}
/** Everything on the page, with what stands in the fields. */
const pageText = () =>
  [
    document.body.textContent,
    ...[...document.querySelectorAll<HTMLInputElement>('input, textarea')].map((e) => e.value),
  ].join('\n');
const notices = () => screen.queryAllByText(CLOSED);

let copied: string[] = [];
const copy = async () => {
  await act(async () => {
    press('Copy my text');
    await Promise.resolve();
  });
  return copied.at(-1);
};

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  copied = [];
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: (text: string) => {
        copied.push(text);
        return Promise.resolve();
      },
    },
  });
  onCreated.mockClear();
  startTestSession();
  resetThreadDrafts();
});
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.restoreAllMocks();
});

describe('a loss of access with the form open', () => {
  it.each([
    ['channel:removed', loseChannel],
    ['project:removed', loseProject],
    [
      'a refusal of the thread',
      ({ set }: View) => {
        set({ isRefused: true });
      },
    ],
  ])('hides the drafts at once: %s', async (_name, lose) => {
    const api = useApi();
    const view = renderThread();
    await openForm();
    type(1, 'Title', 'My title');
    type(2, 'Description', 'My text');
    const { asked, reads } = structuredClone(api);
    lose(view);
    // Nothing is waited for.
    expect(dialog()).not.toBeInTheDocument();
    expect(pageText()).not.toContain('Secret');
    expect(notices()).toHaveLength(1);
    expect(screen.getByRole('complementary', { name: 'Thread' })).toHaveFocus();
    expect(await copy()).toBe('My title\n\nMy text');
    expect(await screen.findByText('Text copied')).toBeInTheDocument();
    expect(api).toMatchObject({ asked, reads, created: [] });
  });

  it.each([
    ['another channel', 'channel:removed', { channelIds: [OTHER_CHANNEL] }],
    ['another project', 'project:removed', removedFrom('API')],
    ['another workspace', 'project:removed', removedFrom('WEB', 'other')],
  ])('stays when it is about %s', async (_name, event, payload) => {
    useApi();
    const { emit } = renderThread();
    await openForm();
    type(1, 'Title', 'My title');
    emit(event, payload);
    expect(field(1, 'Title')).toHaveValue('My title');
    expect(notices()).toHaveLength(0);
  });

  it('stays when an earlier membership has ended', async () => {
    useApi();
    const { emit } = renderThread();
    await openForm();
    emit('project:added', {
      workspaceSlug: SLUG,
      projectKey: 'WEB',
      addedAt: '2026-12-29T10:00:01.000Z',
    });
    emit('project:removed', removedFrom('WEB'));
    expect(field(1, 'Title')).toHaveValue('Secret title 1');
  });

  it('offers no text when the person changed no words', async () => {
    useApi();
    const view = renderThread();
    await openForm();
    fireEvent.click(within(row(1)).getByRole('checkbox'));
    // The browser gives the line break of the model back as its own.
    fireEvent.blur(field(1, 'Description'));
    type(2, 'Title', ' Secret  title 2 ');
    loseChannel(view);
    expect(notices()).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Copy my text' })).not.toBeInTheDocument();
  });

  it('gives the notice back when the text could not be copied', async () => {
    useApi();
    const view = renderThread();
    await openForm();
    type(1, 'Title', 'My title');
    loseChannel(view);
    const { clipboard } = navigator;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    press('Copy my text');
    await screen.findByText('Could not copy the text. Try again.');
    await waitFor(() => {
      expect(notices()).toHaveLength(0);
    });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard });
    expect(await copy()).toBe('My title');
  });

  it('takes the notice away with the session', async () => {
    useApi();
    const view = renderThread();
    await openForm();
    type(1, 'Title', 'My title');
    loseChannel(view);
    await act(() => leaveFromAnotherTab({ queryClient: view.queryClient }));
    await waitFor(() => {
      expect(notices()).toHaveLength(0);
    });
  });

  it.each<[string, () => unknown]>([
    ['its time is over', () => vi.advanceTimersByTimeAsync(10 * 60_000)],
    [
      'it is closed by hand',
      () => {
        const notice = screen.getByText(CLOSED).closest<HTMLElement>('[data-slot="toast"]')!;
        fireEvent.click(within(notice).getByRole('button', { name: 'Close' }));
      },
    ],
    [
      'the text is copied',
      () => {
        press('Copy my text');
      },
    ],
    ['the session ends', () => leaveFromAnotherTab()],
  ])('leaves no listener of the session once %s', async (_name, end) => {
    useApi();
    const view = renderThread();
    await openForm();
    type(1, 'Title', 'My title');
    // The panel may go before the notice does.
    const active = new Set<unknown>();
    const { subscribe } = sessionStore;
    vi.spyOn(sessionStore, 'subscribe').mockImplementation((listener) => {
      const stop = subscribe(listener);
      active.add(listener);
      return () => {
        active.delete(listener);
        stop();
      };
    });
    vi.useFakeTimers();
    try {
      loseChannel(view);
      view.set({ isMounted: false });
      expect(active.size).toBe(1);
      await act(async () => {
        await end();
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(notices()).toHaveLength(0);
      expect(active.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('copies nothing once a sign-out has begun', async () => {
    useApi();
    // Told of the end of the session before the notice is.
    const pressed = vi.fn(() => {
      press('Copy my text');
    });
    stops.push(sessionStore.subscribe(pressed));
    const view = renderThread();
    await openForm();
    type(1, 'Title', 'My title');
    loseChannel(view);
    await act(() => leaveFromAnotherTab({ queryClient: view.queryClient }));
    expect(pressed).toHaveBeenCalled();
    expect(copied).toEqual([]);
  });

  it('says so once when both events come together', async () => {
    useApi();
    const view = renderThread();
    await openForm();
    act(() => {
      loseChannel(view);
      loseProject(view);
    });
    expect(notices()).toHaveLength(1);
  });

  it('takes no drafts that were read before the loss and handed over after it', () => {
    const place = { workspaceSlug: SLUG, projectKey: 'WEB', channelId: CHANNEL };
    beginRequest('key', place);
    acceptRequest('key', 'request');
    withholdDrafts('key');
    openDrafts('key', 'request', TWO);
    expect(getThreadDrafts('key')).toMatchObject({ requestId: 'request', edited: null });
  });

  it('is blank while it fades out', async () => {
    holdExitAnimation();
    const api = useApi();
    const view = renderThread();
    await openForm();
    const create = screen.getByRole('button', { name: 'Create' });
    loseChannel(view);
    expect(document.querySelector('[data-slot="modal"]')).toHaveAttribute('data-state', 'closed');
    expect(pageText()).not.toContain('Secret');
    fireEvent.click(create);
    // Nor does the window that is going ask for the list again.
    expect(document.querySelector('[data-slot="ai-drafts-status"]')).not.toBeInTheDocument();
    expect(api).toMatchObject({ created: [], asked: [`${REQUEST}1`], reads: [`${REQUEST}1`] });
  });

  it('offers the text of a window that was closed, once, and says nothing without any', async () => {
    useApi();
    const view = renderThread();
    await openForm();
    close();
    view.set({ isMounted: false });
    loseChannel(view);
    expect(notices()).toHaveLength(0);

    view.set({ isMounted: true });
    await openForm();
    type(1, 'Title', 'My title');
    close();
    view.set({ isMounted: false });
    loseChannel(view);
    loseProject(view);
    expect(notices()).toHaveLength(1);
    expect(await copy()).toBe('My title');
  });
});

describe('a reconnect, with an event missed meanwhile', () => {
  /** The socket is connected again, and `answer` is what the api says of the channel. */
  const reconnect = async (answer: () => Response | Promise<Response>) => {
    const asked: string[] = [];
    server.use(
      http.get('/api/workspaces/:slug/channels/:id', ({ params }) => {
        asked.push(`${String(params.slug)}/${String(params.id)}`);
        return answer();
      }),
    );
    await act(async () => {
      for (const listener of getSocket().listeners('connect')) listener();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    // Each query client of this file asks for itself.
    return [...new Set(asked)];
  };
  /** A list with a typed title, in a thread that is not open any more. */
  const leaveList = async () => {
    const view = renderThread();
    await openForm();
    type(1, 'Title', 'My title');
    close();
    view.set({ isMounted: false });
  };

  it.each([403, 404])('hides the list of a channel that is not open: %i', async (status) => {
    useApi();
    await leaveList();
    expect(await reconnect(() => refusal(status, 'channel.not_found'))).toEqual([
      `${SLUG}/${CHANNEL}`,
    ]);
    expect(getThreadDrafts(`${SLUG}/${ROOT}`)).toMatchObject({ edited: null, isWithheld: true });
    expect(notices()).toHaveLength(1);
    expect(await copy()).toBe('My title');
  });

  it.each([
    ['is still there', () => HttpResponse.json({ id: CHANNEL })],
    ['fails to be read', () => refusal(503, 'service.unavailable')],
    ['gives no answer', () => HttpResponse.error()],
  ])('keeps the list when its channel %s', async (_name, answer) => {
    useApi();
    await leaveList();
    await reconnect(answer);
    expect(getThreadDrafts(`${SLUG}/${ROOT}`)?.edited?.tasks[0]?.title).toBe('My title');
    expect(notices()).toHaveLength(0);
  });

  it('takes a late refusal for the list opened again, and gives the text and the list back', async () => {
    const api = useApi();
    const view = renderThread();
    await openForm();
    const held = Promise.withResolvers<Response>();
    await reconnect(() => held.promise.then((response) => response.clone()));
    loseChannel(view);
    // The same request is read again.
    await openForm();
    expect(api.asked).toHaveLength(1);
    type(1, 'Title', 'My title');
    await act(async () => {
      held.resolve(refusal(404, 'channel.not_found'));
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(dialog()).not.toBeInTheDocument();
    expect(await copy()).toBe('My title');
    await openForm();
    expect(field(1, 'Title')).toHaveValue('Secret title 1');
    expect(api.asked).toHaveLength(1);
  });

  it('asks for nothing when no list is kept', async () => {
    useApi();
    const view = renderThread();
    await openForm();
    loseChannel(view);
    expect(getThreadDrafts(`${SLUG}/${ROOT}`)?.requestId).not.toBeNull();
    expect(await reconnect(() => refusal(404, 'channel.not_found'))).toEqual([]);
  });

  it('takes a late refusal for the list it was asked about only', async () => {
    useApi();
    await leaveList();
    const held = Promise.withResolvers<Response>();
    await reconnect(() => held.promise.then((response) => response.clone()));
    act(() => {
      resetThreadDrafts();
      const key = `${SLUG}/${ROOT}`;
      beginRequest(key, { workspaceSlug: SLUG, projectKey: 'WEB', channelId: CHANNEL });
      acceptRequest(key, 'newer');
      openDrafts(key, 'newer', TWO);
    });
    await act(async () => {
      held.resolve(refusal(404, 'channel.not_found'));
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(getThreadDrafts(`${SLUG}/${ROOT}`)?.edited?.requestId).toBe('newer');
  });

  it('says nothing of a refusal that comes after a sign-out', async () => {
    useApi();
    await leaveList();
    const held = Promise.withResolvers<Response>();
    await reconnect(() => held.promise.then((response) => response.clone()));
    await act(() => leaveFromAnotherTab());
    await act(async () => {
      held.resolve(refusal(404, 'channel.not_found'));
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(notices()).toHaveLength(0);
  });
});

it('closes the window opened again with Escape, and the notice stays', async () => {
  useApi();
  const view = renderThread();
  await openForm();
  type(1, 'Title', 'My title');
  loseChannel(view);
  await openForm();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
  expect(dialog()).not.toBeInTheDocument();
  expect(notices()).toHaveLength(1);
});

describe('a window without a form', () => {
  it('takes nothing from what was asked before the loss, and reads it anew when opened', async () => {
    const api = useApi();
    const old = {
      ...aiRequestMock('done'),
      id: `${REQUEST}1`,
      kind: 'TASKS',
      result: { text: 'x', sufficient: true, citations: [], taskDrafts: TWO },
    };
    const post = holdAnswer(() => HttpResponse.json(old, { status: 201 }));
    const get = holdAnswer(() => HttpResponse.json(old));
    server.use(
      http.post('/api/ai/requests', post.handler, { once: true }),
      http.get('/api/ai/requests/:id', get.handler, { once: true }),
    );
    const view = renderThread();
    open();
    await post.asked;
    loseChannel(view);
    expect(dialog()).not.toBeInTheDocument();
    expect(notices()).toHaveLength(1);
    const [create] = view.queryClient.getMutationCache().findAll({ status: 'pending' });
    post.answer();
    await waitFor(() => {
      expect(create?.state.status).toBe('success');
    });
    // The read of the next opening is under way when access goes again.
    open();
    await get.asked;
    loseProject(view);
    get.answer();
    api.isReadable = false;
    open();
    expect(await screen.findByText(/The answer is hidden/)).toBeInTheDocument();
    expect(pageText()).not.toContain('Secret');
    // The request itself was never sent again.
    expect(api.asked).toEqual([]);
  });

  it('closes while the request waits in the queue', async () => {
    useApi();
    server.use(
      http.get('/api/ai/requests/:id', () =>
        HttpResponse.json({ ...aiRequestMock('queued'), kind: 'TASKS' }),
      ),
    );
    const view = renderThread();
    open();
    await screen.findByText('Your request is in the queue');
    view.set({ isRefused: true });
    expect(dialog()).not.toBeInTheDocument();
    expect(notices()).toHaveLength(1);
  });
});

describe('access is back', () => {
  it.each([
    ['channel:removed', loseChannel],
    [
      'a refusal of the thread',
      ({ set }: View) => {
        set({ isRefused: true });
        set({ isRefused: false });
      },
    ],
  ])(
    'shows the drafts only from a read asked after %s, without the edits',
    async (_n, lose) => {
      const api = useApi();
      const view = renderThread();
      await openForm();
      type(1, 'Title', 'My title');
      lose(view);
      const read = holdAnswer(() => refusal(503, 'service.unavailable'));
      server.use(http.get('/api/ai/requests/:id', read.handler, { once: true }));
      open();
      await read.asked;
      expect(pageText()).not.toContain('Secret');
      read.answer();
      await waitFor(
        () => {
          expect(field(1, 'Title')).toHaveValue('Secret title 1');
        },
        { timeout: 8000 },
      );
      expect(api.asked).toHaveLength(1);
    },
    15_000,
  );

  it('asks for a new list after tasks were sent from the old one', async () => {
    const api = useApi();
    server.use(http.post(TASKS, () => HttpResponse.error(), { once: true }));
    const view = renderThread();
    await openForm();
    press('Create');
    await screen.findByText(/No answer from the server/);
    loseChannel(view);
    expect(
      screen.getByText(/No answer about one task: it may have been created\./),
    ).toBeInTheDocument();
    open();
    await screen.findByText('The new tasks are not ticked', { exact: false });
    expect(api.asked).toHaveLength(2);
    expect(within(row(1)).getByRole('checkbox')).not.toBeChecked();
  });
});

describe('a loss while tasks are created', () => {
  it('ends the creation under way, sends nothing after it and tells without channel text', async () => {
    const api = useApi([secret(1, ANN.id), secret(2)]);
    const held = holdAnswer(taskOf('WEB-7'));
    server.use(http.post(TASKS, held.handler, { once: true }));
    const view = renderThread();
    await openForm();
    type(2, 'Title', 'My title');
    press('Create');
    await held.asked;
    loseChannel(view);
    expect(dialog()).not.toBeInTheDocument();
    // Another list is on screen when the answer comes.
    open();
    await screen.findByText('The new tasks are not ticked', { exact: false });
    held.answer();
    expect(await screen.findByText('1 task created')).toBeInTheDocument();
    expect(
      screen.getByText('The assignee wasn’t set: WEB-7. 1 task was not created.'),
    ).toBeInTheDocument();
    expect(api).toMatchObject({ created: [], patched: [] });
    expect(onCreated).not.toHaveBeenCalled();
    expect(within(row(1)).getByRole('status')).toBeEmptyDOMElement();
    close();
    expect(await copy()).toBe('My title');
  });

  it('offers no text of a task that was created', async () => {
    useApi();
    server.use(
      http.post(TASKS, async ({ request }) =>
        ((await request.json()) as CreateTaskRequest).title === 'Created title'
          ? taskOf('WEB-1')()
          : refusal(403, 'task.write_forbidden'),
      ),
    );
    const view = renderThread();
    await openForm();
    type(1, 'Title', 'Created title');
    type(2, 'Title', 'Refused title');
    press('Create');
    await screen.findByText('1 task created. Not created: 1.');
    loseChannel(view);
    expect(await copy()).toBe('Refused title');
  });

  it('sends no next task when the answer and the loss come together', async () => {
    const api = useApi();
    const view = renderThread();
    await openForm();
    onCreated.mockImplementationOnce(() => {
      void applyChannelRemoved(view.queryClient, { channelIds: [CHANNEL] });
    });
    press('Create');
    expect(await screen.findByText('1 task created')).toBeInTheDocument();
    expect(api.created).toHaveLength(1);
  });

  it.each([
    [404, 'project.not_found'],
    [403, 'task.source_message_forbidden'],
  ])('takes the refusal %i %s of a task for the loss', async (status, code) => {
    useApi();
    server.use(http.post(TASKS, () => refusal(status, code)));
    renderThread();
    await openForm();
    type(1, 'Title', 'My title');
    press('Create');
    expect(await screen.findByText('No tasks created')).toBeInTheDocument();
    expect(screen.getByText('2 tasks were not created.')).toBeInTheDocument();
    expect(dialog()).not.toBeInTheDocument();
    expect(notices()).toHaveLength(1);
    expect(await copy()).toBe('My title');
  });
});

describe('the answers to "Suggest again"', () => {
  it.each([
    [404, 'channel.not_found'],
    [403, 'access.forbidden'],
  ])('hides the list when it is refused with %i %s', async (status, code) => {
    useApi();
    renderThread();
    await openForm();
    type(1, 'Title', 'My title');
    server.use(http.post('/api/ai/requests', () => refusal(status, code)));
    press('Suggest again');
    await waitFor(() => {
      expect(dialog()).not.toBeInTheDocument();
    });
    expect(notices()).toHaveLength(1);
    expect(await copy()).toBe('My title');
  });

  it.each([
    ['503', () => refusal(503, 'service.unavailable')],
    ['429', () => HttpResponse.json(aiQuotaExhaustedMock(), { status: 429 })],
    ['no answer', () => HttpResponse.error()],
    ['a support session', () => refusal(403, 'impersonation.forbidden')],
  ])('keeps the list for %s', async (_name, answer) => {
    useApi();
    renderThread();
    await openForm();
    type(1, 'Title', 'My title');
    server.use(http.post('/api/ai/requests', answer));
    press('Suggest again');
    await screen.findByRole('alert');
    expect(field(1, 'Title')).toHaveValue('My title');
    expect(notices()).toHaveLength(0);
  });

  it.each([
    ['hidden', () => HttpResponse.json(aiRequestMock('hidden'))],
    ['404', () => refusal(404, 'ai.request_not_found')],
  ])('does not lead back to the previous list when the new one is %s', async (_name, answer) => {
    useApi();
    renderThread();
    await openForm();
    type(1, 'Title', 'My title');
    server.use(http.get('/api/ai/requests/:id', answer));
    press('Suggest again');
    await waitFor(() => {
      expect(dialog()).not.toBeInTheDocument();
    });
    expect(await copy()).toBe('My title');
    open();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Suggest again' })).toBeInTheDocument();
    });
    expect(
      screen.queryByRole('button', { name: 'Back to the previous list' }),
    ).not.toBeInTheDocument();
  });

  it('says why the first request was refused, in the window', async () => {
    useApi();
    server.use(http.post('/api/ai/requests', () => refusal(404, 'channel.not_found')));
    renderThread();
    open();
    expect(await screen.findByRole('button', { name: 'Suggest again' })).toBeInTheDocument();
    expect(notices()).toHaveLength(0);
  });
});

/** A small generator with a seed, so that a failing order can be run again. */
function randomFrom(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((state / 2_147_483_648) * below);
  };
}

describe('in any order', () => {
  it.each(Array.from({ length: 20 }, (_, index) => index + 1))(
    'shows nothing lost and loses no typed text: seed %i',
    async (seed) => {
      const random = randomFrom(seed);
      const api = useApi();
      const view = renderThread();
      let typed: string[] = [];
      let isRefused = false;
      const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 5)));
      const lose = async (how: () => void) => {
        const before = copied.length;
        const wasShown = dialog() !== null;
        const seen = notices().length;
        how();
        expect(pageText()).not.toContain('Secret');
        expect(dialog()).not.toBeInTheDocument();
        expect(notices().length - seen).toBe(wasShown || typed.length > 0 ? 1 : 0);
        if (typed.length > 0) {
          const buttons = screen.getAllByRole('button', { name: 'Copy my text' });
          await act(async () => {
            fireEvent.click(buttons.at(-1)!);
            await Promise.resolve();
          });
          expect(copied).toHaveLength(before + 1);
          for (const text of typed) expect(copied.at(-1)).toContain(text);
          expect(copied.at(-1)).not.toContain('Secret');
          typed = [];
        }
      };
      for (let step = 0; step < 14; step += 1) {
        const form = screen.queryByRole('group', { name: 'Task 1' });
        switch (random(8)) {
          case 0:
          case 1:
            if (!dialog() && !isRefused) open();
            break;
          case 2:
          case 3:
            if (form) {
              const text = `mine ${String(step)}`;
              typed = [text];
              type(1, 'Title', text);
            }
            break;
          case 4:
            await lose(() => {
              loseChannel(view);
            });
            break;
          case 5:
            await lose(() => {
              loseProject(view);
            });
            break;
          case 6:
            if (isRefused) view.set({ isRefused: false });
            else
              await lose(() => {
                view.set({ isRefused: true });
              });
            isRefused = !isRefused;
            break;
          default:
            api.isReadable = !api.isReadable;
        }
        if (random(2) === 0) await settle();
        if (typed.length > 0 && dialog()) expect(field(1, 'Title')).toHaveValue(typed[0]);
      }
      expect(api.created).toEqual([]);
    },
  );
});
