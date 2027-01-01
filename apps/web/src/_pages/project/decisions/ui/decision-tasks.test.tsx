import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { doubtDecisionLinks } from '@/entities/decision';
import { server } from '@/shared/api-mocks-node';
import { createQueryClient, getDecisionListQueryKey, sessionStore } from '@/shared/api';
import {
  holdAnswer,
  leaveFromAnotherTab,
  renderWithApi,
  startTestSession,
} from '@/shared/lib/testing';
import { type ToastInput } from '@/shared/ui/toast';
import { ProjectDecisions } from './project-decisions';

(Element.prototype as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;

const SLUG = 'team';
const KEY = 'WEB';
const project = `/api/workspaces/${SLUG}/projects/${KEY}`;
const url = `${project}/decisions`;
const ID = '0198e99f-5b4d-7b3f-b58f-0e675c876ec1';
const linkUrl = `${url}/${ID}/tasks/:taskKey`;

const ref = (key: string, title: string) => ({ key, title, status: 'IN_PROGRESS' });
const FIRST = ref('WEB-1', 'Move the data');
const SECOND = ref('WEB-2', 'Drop the old base');

const decision = (overrides: Record<string, unknown> = {}) => ({
  id: ID,
  projectKey: KEY,
  title: 'Use PostgreSQL',
  body: 'Transactions.',
  status: 'ACCEPTED',
  author: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2', name: 'Ann' },
  createdAt: '2026-12-10T09:00:00.000Z',
  sourceMessage: null,
  sourceThread: null,
  supersedes: null,
  supersedeReason: null,
  supersededBy: null,
  tasks: [],
  ...overrides,
});

const failure = (status: number, code: string) =>
  HttpResponse.json({ statusCode: status, code, message: code }, { status });

/** The log as the server holds it: `tasks` of the one decision. */
function serve(tasks: unknown[]) {
  const state = { tasks, reads: 0, writes: [] as string[] };
  server.use(
    http.get(url, () => {
      state.reads += 1;
      return HttpResponse.json([decision({ tasks: state.tasks })]);
    }),
    http.get(`${project}/tasks`, () => HttpResponse.json([FIRST, SECOND])),
    http.put(linkUrl, ({ params }) => {
      state.writes.push(`put ${String(params.taskKey)}`);
      state.tasks = [...state.tasks, params.taskKey === 'WEB-2' ? SECOND : FIRST];
      return HttpResponse.json(decision({ tasks: state.tasks }));
    }),
    http.delete(linkUrl, ({ params }) => {
      state.writes.push(`delete ${String(params.taskKey)}`);
      state.tasks = state.tasks.filter((task) => (task as typeof FIRST).key !== params.taskKey);
      return HttpResponse.json(decision({ tasks: state.tasks }));
    }),
  );
  return state;
}

function open() {
  const queryClient = createQueryClient({ retry: false });
  renderWithApi(<ProjectDecisions workspaceSlug={SLUG} projectKey={KEY} />, {
    locale: 'en',
    queryClient,
  });
  return { queryClient, user: userEvent.setup() };
}

const field = () => screen.findByRole('combobox', { name: 'Link a task to “Use PostgreSQL”' });
const linkButton = () => screen.getByRole('button', { name: 'Link the task to “Use PostgreSQL”' });
const row = (name: string) => screen.queryByRole('link', { name });

const toasts = vi.hoisted((): ToastInput[] => []);
vi.mock('@/shared/ui/toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/shared/ui/toast')>()),
  toast: (input: ToastInput) => {
    toasts.push(input);
  },
}));

describe('the tasks of a decision (UL-380)', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
    toasts.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shows each linked task with its status and a link to it', async () => {
    serve([FIRST]);
    open();

    const link = await screen.findByRole('link', { name: 'WEB-1 Move the data' });
    expect(link).toHaveAttribute('href', `/workspaces/${SLUG}/projects/${KEY}/tasks/WEB-1`);
    expect(screen.getByText('In progress')).toBeInTheDocument();
    expect(screen.queryByText('No linked tasks.')).not.toBeInTheDocument();
  });

  it('links a suggested task at once and clears the field after the answer', async () => {
    serve([]);
    const held = holdAnswer(() => HttpResponse.json(decision({ tasks: [SECOND] })));
    server.use(http.put(linkUrl, held.handler));
    const { user } = open();

    expect(await screen.findByText('No linked tasks.')).toBeInTheDocument();
    await user.click(await field());
    await waitFor(() => {
      expect(document.querySelectorAll('datalist option')).toHaveLength(2);
    });
    await user.type(await field(), 'web-2{Enter}');

    // Before the answer, and one request for two submits.
    expect(await screen.findByRole('link', { name: 'WEB-2 Drop the old base' })).toBeVisible();
    expect(linkButton()).toBeDisabled();
    expect(await field()).toHaveValue('web-2');
    server.use(http.get(url, () => HttpResponse.json([decision({ tasks: [SECOND] })])));
    held.answer();
    await waitFor(async () => {
      expect(await field()).toHaveValue('');
    });
    expect(toasts).toEqual([{ title: 'WEB-2 is linked to the decision.' }]);
  });

  it('sends one request for a double press', async () => {
    const state = serve([]);
    open();
    const input = await field();
    await userEvent.type(input, 'WEB-1');

    const form = input.closest('form')!;
    act(() => {
      form.requestSubmit();
      form.requestSubmit();
    });

    expect(await screen.findByRole('link', { name: 'WEB-1 Move the data' })).toBeVisible();
    await waitFor(() => {
      expect(state.writes).toEqual(['put WEB-1']);
    });
  });

  it('offers nothing to send until the text is a task key', async () => {
    const state = serve([]);
    const { user } = open();

    await user.type(await field(), 'data{Enter}');

    expect(linkButton()).toBeDisabled();
    expect(state.writes).toEqual([]);
  });

  it('takes the row back and keeps the text when the link fails, and says why', async () => {
    serve([]);
    const held = holdAnswer(() => failure(409, 'decision.too_many_tasks'));
    server.use(http.put(linkUrl, held.handler));
    const { user } = open();
    await user.click(await field());
    await waitFor(() => {
      expect(document.querySelectorAll('datalist option')).toHaveLength(2);
    });
    await user.type(await field(), 'WEB-1{Enter}');
    expect(await screen.findByRole('link', { name: 'WEB-1 Move the data' })).toBeVisible();

    // The read that follows fails too: only the rollback can put things right.
    server.use(http.get(url, () => HttpResponse.error()));
    held.answer();

    await waitFor(() => {
      expect(row('WEB-1 Move the data')).not.toBeInTheDocument();
    });
    expect(await field()).toHaveValue('WEB-1');
    expect(toasts).toEqual([
      {
        title: 'Couldn’t link WEB-1',
        description: 'This decision already has as many linked tasks as it can have.',
        palette: 'danger',
      },
    ]);
  });

  it('removes a row at once, moves the focus to the heading and puts the row back on a failure', async () => {
    serve([FIRST, SECOND]);
    const held = holdAnswer(() => failure(500, 'server.internal'));
    server.use(http.delete(linkUrl, held.handler));
    const { user } = open();
    const remove = await screen.findByRole('button', {
      name: 'Remove WEB-1 from “Use PostgreSQL”',
    });

    remove.focus();
    await user.keyboard('{Enter}');

    // Marked at once, before the answer.
    await waitFor(() => {
      expect(row('WEB-1 Move the data')).toHaveClass('line-through');
    });
    expect(remove).toBeDisabled();
    expect(screen.getByRole('heading', { name: 'Tasks' })).toHaveFocus();
    // One change of a decision at a time.
    expect(
      screen.getByRole('button', { name: 'Remove WEB-2 from “Use PostgreSQL”' }),
    ).toBeDisabled();

    server.use(http.get(url, () => HttpResponse.error()));
    held.answer();
    await waitFor(() => {
      expect(row('WEB-1 Move the data')).not.toHaveClass('line-through');
    });
    const rows = within(screen.getByRole('region', { name: 'Tasks of “Use PostgreSQL”' }))
      .getAllByRole('link')
      .map((link) => link.textContent);
    expect(rows).toEqual(['WEB-1 Move the data', 'WEB-2 Drop the old base']);
    // A server fault says nothing of what was stored.
    expect(toasts[0]?.description).toBe(
      'No clear answer came. The list is read again and shows what is stored.',
    );
  });

  it('takes every title out on a refusal of access, and brings none back', async () => {
    serve([FIRST]);
    const { user } = open();
    await screen.findByRole('link', { name: 'WEB-1 Move the data' });
    server.use(
      http.delete(linkUrl, () => failure(404, 'project.not_found')),
      http.get(url, () => failure(500, 'server.internal')),
    );

    await user.click(screen.getByRole('button', { name: 'Remove WEB-1 from “Use PostgreSQL”' }));

    expect(await screen.findByText('Couldn’t load decisions')).toBeInTheDocument();
    expect(row('WEB-1 Move the data')).not.toBeInTheDocument();
  });

  it('drops the answer that comes after the session has ended', async () => {
    startTestSession();
    serve([]);
    const held = holdAnswer(() => HttpResponse.json(decision({ tasks: [FIRST] })));
    server.use(http.put(linkUrl, held.handler));
    const { user, queryClient } = open();
    await user.type(await field(), 'WEB-1{Enter}');
    await held.asked;

    await act(() => leaveFromAnotherTab());
    const write = vi.spyOn(queryClient, 'setQueryData');
    const cancel = vi.spyOn(queryClient, 'cancelQueries');
    held.answer();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(write).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
    expect(toasts).toEqual([]);
  });

  it('keeps the place of a removed row, so that a second press meets nothing else', async () => {
    const state = serve([FIRST, SECOND]);
    const { user } = open();
    const name = 'Remove WEB-1 from “Use PostgreSQL”';
    await user.click(await screen.findByRole('button', { name }));

    await waitFor(() => {
      expect(toasts).toHaveLength(1);
    });
    await waitFor(() => {
      expect(state.reads).toBe(2);
    });
    const rows = within(
      screen.getByRole('region', { name: 'Tasks of “Use PostgreSQL”' }),
    ).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    // As it was, struck through: nothing of it changes its size.
    expect(rows[0]).toHaveTextContent('WEB-1 removed');
    expect(within(rows[0]!).getByRole('link')).toHaveClass('line-through');
    expect(within(rows[0]!).getByRole('button', { name })).toBeDisabled();
    expect(rows[1]).toHaveTextContent('Drop the old base');
    await user.click(within(rows[0]!).getByRole('button', { name }));
    expect(state.writes).toEqual(['delete WEB-1']);

    // Linked again, it comes back where it was.
    await user.type(await field(), 'WEB-1{Enter}');
    await screen.findByRole('link', { name: 'WEB-1 Move the data' });
    await waitFor(() => {
      expect(state.reads).toBe(3);
    });
    expect(
      within(screen.getByRole('region', { name: 'Tasks of “Use PostgreSQL”' }))
        .getAllByRole('link')
        .map((link) => link.textContent),
    ).toEqual(['WEB-1 Move the data', 'WEB-2 Drop the old base']);
  });

  it('keeps the field, its text and the focus while the titles may not be shown', async () => {
    serve([FIRST]);
    const { user, queryClient } = open();
    await screen.findByRole('link', { name: 'WEB-1 Move the data' });
    const input = await field();
    await user.click(input);
    await waitFor(() => {
      expect(document.querySelectorAll('datalist option')).toHaveLength(1);
    });
    await user.keyboard('WEB');
    server.use(http.get(url, () => failure(500, 'server.internal'), { once: true }));

    // What a reconnect does.
    await act(async () => {
      doubtDecisionLinks(queryClient);
      await queryClient.refetchQueries({ queryKey: getDecisionListQueryKey(SLUG, KEY) });
    });

    expect(await screen.findByText('Couldn’t check the linked tasks.')).toBeInTheDocument();
    expect(row('WEB-1 Move the data')).not.toBeInTheDocument();
    expect(
      JSON.stringify(queryClient.getQueryData(getDecisionListQueryKey(SLUG, KEY))),
    ).not.toContain('Move the data');
    expect(document.querySelectorAll('datalist option')).toHaveLength(0);
    expect(await field()).toBe(input);
    expect(input).toHaveValue('WEB');
    expect(input).toHaveFocus();

    const block = screen.getByRole('region', { name: 'Tasks of “Use PostgreSQL”' });
    await user.click(within(block).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('link', { name: 'WEB-1 Move the data' })).toBeInTheDocument();
  });

  it('keeps the block of a replaced decision while its titles are checked', async () => {
    const old = decision({ status: 'SUPERSEDED', tasks: [FIRST] });
    const current = decision({
      id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec9',
      title: 'Use SQLite',
      supersedes: { id: ID, title: 'Use PostgreSQL' },
    });
    server.use(
      http.get(url, () =>
        HttpResponse.json([current, { ...old, supersededBy: { id: current.id, title: 'x' } }]),
      ),
    );
    const { queryClient } = open();
    await screen.findByRole('link', { name: 'WEB-1 Move the data' });
    server.use(http.get(url, () => failure(500, 'server.internal'), { once: true }));

    await act(async () => {
      doubtDecisionLinks(queryClient);
      await queryClient.refetchQueries({ queryKey: getDecisionListQueryKey(SLUG, KEY) });
    });

    // Both blocks say so: the current one, and the replaced one that had tasks.
    await waitFor(() => {
      expect(screen.getAllByText('Couldn’t check the linked tasks.')).toHaveLength(2);
    });
  });

  it('leaves the focus on the heading when Retry goes', async () => {
    serve([FIRST]);
    const { user, queryClient } = open();
    await screen.findByRole('link', { name: 'WEB-1 Move the data' });
    server.use(http.get(url, () => failure(500, 'server.internal'), { once: true }));
    await act(async () => {
      doubtDecisionLinks(queryClient);
      await queryClient.refetchQueries({ queryKey: getDecisionListQueryKey(SLUG, KEY) });
    });
    const block = screen.getByRole('region', { name: 'Tasks of “Use PostgreSQL”' });
    const retry = await within(block).findByRole('button', { name: 'Retry' });

    retry.focus();
    await user.keyboard('{Enter}');

    await screen.findByRole('link', { name: 'WEB-1 Move the data' });
    expect(within(block).getByRole('heading', { name: 'Tasks' })).toHaveFocus();
  });

  it('measures the list again when its size changes without a render', async () => {
    const watched: { resize: () => void; list: Element }[] = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        resize: () => void;
        constructor(resize: () => void) {
          this.resize = resize;
        }
        observe(list: Element) {
          watched.push({ resize: this.resize, list });
        }
        unobserve() {}
        disconnect() {}
      },
    );
    serve([FIRST]);
    const { queryClient } = open();
    await screen.findByRole('link', { name: 'WEB-1 Move the data' });
    const { list, resize } = watched.findLast(({ list }) => list.querySelector('ul'))!;
    // A narrower window wraps the rows.
    Object.defineProperty(list, 'offsetHeight', { configurable: true, value: 120 });
    act(resize);
    Object.defineProperty(list, 'offsetHeight', { configurable: true, value: 0 });
    server.use(http.get(url, () => failure(500, 'server.internal'), { once: true }));

    await act(async () => {
      doubtDecisionLinks(queryClient);
      await queryClient.refetchQueries({ queryKey: getDecisionListQueryKey(SLUG, KEY) });
    });

    await waitFor(() => {
      expect(list).toHaveStyle({ minHeight: '120px' });
    });
  });

  it('shows on a second removal what the row showed then', async () => {
    const state = serve([FIRST]);
    const { user } = open();
    const name = 'Remove WEB-1 from “Use PostgreSQL”';
    await user.click(await screen.findByRole('button', { name }));
    await waitFor(() => {
      expect(state.reads).toBe(2);
    });
    server.use(
      http.put(linkUrl, () => {
        state.tasks = [{ ...FIRST, title: 'Move it all' }];
        return HttpResponse.json(decision({ tasks: state.tasks }));
      }),
    );
    await user.type(await field(), 'WEB-1{Enter}');
    await screen.findByRole('link', { name: 'WEB-1 Move it all' });
    await waitFor(() => {
      expect(screen.getByRole('button', { name })).toBeEnabled();
    });

    await user.click(screen.getByRole('button', { name }));

    await waitFor(() => {
      expect(state.reads).toBe(4);
    });
    expect(row('WEB-1 Move it all')).toHaveClass('line-through');
    expect(row('WEB-1 Move the data')).not.toBeInTheDocument();
  });

  it.each(['link', 'unlink'] as const)(
    'leaves what a read showed since, when no answer to a %s comes',
    async (change) => {
      const state = serve(change === 'link' ? [] : [FIRST]);
      const held = holdAnswer(() => HttpResponse.error());
      server.use(
        change === 'link' ? http.put(linkUrl, held.handler) : http.delete(linkUrl, held.handler),
      );
      const { user, queryClient } = open();
      if (change === 'link') {
        await user.click(await field());
        await waitFor(() => {
          expect(document.querySelectorAll('datalist option')).toHaveLength(2);
        });
        await user.type(await field(), 'WEB-1{Enter}');
      } else {
        await user.click(
          await screen.findByRole('button', { name: 'Remove WEB-1 from “Use PostgreSQL”' }),
        );
      }
      await held.asked;
      // The change is stored, and a read says so while its answer is still missing.
      state.tasks = change === 'link' ? [FIRST] : [];
      await act(() => queryClient.refetchQueries({ queryKey: getDecisionListQueryKey(SLUG, KEY) }));
      server.use(http.get(url, () => HttpResponse.error()));

      held.answer();
      await waitFor(() => {
        expect(toasts).toHaveLength(1);
      });

      const log = queryClient.getQueryData<{ tasks: unknown[] }[]>(
        getDecisionListQueryKey(SLUG, KEY),
      );
      expect(log?.[0]?.tasks).toEqual(state.tasks);
    },
  );

  it('still rolls back after another card has written to the log', async () => {
    serve([FIRST]);
    const held = holdAnswer(() => failure(500, 'server.internal'));
    server.use(http.delete(linkUrl, held.handler));
    const { user, queryClient } = open();
    await user.click(
      await screen.findByRole('button', { name: 'Remove WEB-1 from “Use PostgreSQL”' }),
    );
    await held.asked;
    // What an optimistic change of another decision does.
    act(() => {
      queryClient.setQueryData<object[]>(getDecisionListQueryKey(SLUG, KEY), (log) =>
        log?.map((entry) => ({ ...entry })),
      );
    });
    server.use(http.get(url, () => HttpResponse.error()));

    held.answer();

    await waitFor(() => {
      expect(row('WEB-1 Move the data')).not.toHaveClass('line-through');
    });
  });

  it('drops the title of a removed row at the limit, also with nothing left in the cache', async () => {
    const state = serve([FIRST]);
    const { user, queryClient } = open();
    await user.click(
      await screen.findByRole('button', { name: 'Remove WEB-1 from “Use PostgreSQL”' }),
    );
    await waitFor(() => {
      expect(state.reads).toBe(2);
    });
    const never = holdAnswer(() => HttpResponse.json([decision()]));
    server.use(http.get(url, never.handler));
    const block = screen.getByRole('region', { name: 'Tasks of “Use PostgreSQL”' });

    act(() => {
      doubtDecisionLinks(queryClient);
      void queryClient.refetchQueries({ queryKey: getDecisionListQueryKey(SLUG, KEY) });
    });

    await waitFor(
      () => {
        expect(block).not.toHaveTextContent('Move the data');
      },
      { timeout: 3_000 },
    );
    never.answer();
  });

  it('keeps no title of a removed row once the titles may not be shown', async () => {
    const state = serve([FIRST]);
    const { user, queryClient } = open();
    await user.click(
      await screen.findByRole('button', { name: 'Remove WEB-1 from “Use PostgreSQL”' }),
    );
    await waitFor(() => {
      expect(state.reads).toBe(2);
    });
    server.use(http.get(url, () => failure(500, 'server.internal'), { once: true }));
    await act(async () => {
      doubtDecisionLinks(queryClient);
      await queryClient.refetchQueries({ queryKey: getDecisionListQueryKey(SLUG, KEY) });
    });
    const block = screen.getByRole('region', { name: 'Tasks of “Use PostgreSQL”' });
    await waitFor(() => {
      expect(block).toHaveTextContent('Couldn’t check the linked tasks.');
    });
    expect(block).not.toHaveTextContent('Move the data');

    await user.click(within(block).getByRole('button', { name: 'Retry' }));

    await waitFor(() => {
      expect(block).toHaveTextContent('WEB-1 removed');
    });
    expect(block).not.toHaveTextContent('Move the data');
  });

  it('builds the choices only for the field somebody came to', async () => {
    const other = decision({ id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec9', title: 'Use SQLite' });
    serve([]);
    server.use(http.get(url, () => HttpResponse.json([decision(), other])));
    const { user } = open();

    await user.click(await field());

    await waitFor(() => {
      expect(document.querySelectorAll('datalist option')).toHaveLength(2);
    });
  });

  it('lets a task be removed from a replaced decision, and none be added to it', async () => {
    const old = decision({
      status: 'SUPERSEDED',
      tasks: [FIRST],
      supersededBy: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec9', title: 'Use SQLite' },
    });
    const current = decision({
      id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec9',
      title: 'Use SQLite',
      supersedes: { id: ID, title: 'Use PostgreSQL' },
      supersedeReason: 'Smaller.',
    });
    server.use(http.get(url, () => HttpResponse.json([current, old])));
    open();

    expect(
      await screen.findByRole('button', { name: 'Remove WEB-1 from “Use PostgreSQL”' }),
    ).toBeEnabled();
    expect(
      screen.queryByRole('combobox', { name: 'Link a task to “Use PostgreSQL”' }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole('combobox', { name: 'Link a task to “Use SQLite”' }),
    ).toBeInTheDocument();
  });

  it('scrolls to a decision that only the read after a cached log brings, and once', async () => {
    serve([]);
    const scrolled: string[] = [];
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
      scrolled.push(this.id);
    });
    window.location.hash = `#decision-${ID}`;
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(getDecisionListQueryKey(SLUG, KEY), [], { updatedAt: 0 });
    renderWithApi(<ProjectDecisions workspaceSlug={SLUG} projectKey={KEY} />, {
      locale: 'en',
      queryClient,
    });

    await waitFor(() => {
      expect(scrolled).toEqual([`decision-${ID}`]);
    });
    await act(() => queryClient.refetchQueries({ queryKey: getDecisionListQueryKey(SLUG, KEY) }));
    expect(scrolled).toHaveLength(1);
    window.location.hash = '';
  });

  /** A cached log, and a read on its way that brings `fresh`. */
  function openCached(cached: unknown[], fresh: unknown[]) {
    const held = holdAnswer(() => HttpResponse.json(fresh));
    server.use(http.get(url, held.handler));
    window.location.hash = `#decision-${ID}`;
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(getDecisionListQueryKey(SLUG, KEY), cached, { updatedAt: 0 });
    renderWithApi(<ProjectDecisions workspaceSlug={SLUG} projectKey={KEY} />, {
      locale: 'en',
      queryClient,
    });
    return held;
  }

  it.each(['wheel', 'touchMove', 'pointerDown', 'keyDown'] as const)(
    'does not jump once the person has moved on (%s)',
    async (input) => {
      const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
      const held = openCached([], [decision()]);
      await held.asked;

      fireEvent[input](window);
      held.answer();

      await screen.findByText('Use PostgreSQL');
      expect(scroll).not.toHaveBeenCalled();
      window.location.hash = '';
    },
  );

  it('does not scroll again to a decision it has found while the read was on its way', async () => {
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
    const held = openCached([decision()], [decision({ title: 'Use PostgreSQL 18' })]);
    await held.asked;
    expect(scroll).toHaveBeenCalledTimes(1);

    held.answer();

    await screen.findByText('Use PostgreSQL 18');
    expect(scroll).toHaveBeenCalledTimes(1);
    window.location.hash = '';
  });

  it('does not scroll later to a decision the first read did not bring', async () => {
    const state = serve([]);
    server.use(http.get(url, () => HttpResponse.json([]), { once: true }));
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
    window.location.hash = `#decision-${ID}`;
    const { queryClient } = open();
    await waitFor(() => {
      expect(queryClient.getQueryData(getDecisionListQueryKey(SLUG, KEY))).toEqual([]);
    });

    await act(() => queryClient.refetchQueries({ queryKey: getDecisionListQueryKey(SLUG, KEY) }));
    await screen.findByText('Use PostgreSQL');

    expect(state.reads).toBe(1);
    expect(scroll).not.toHaveBeenCalled();
    window.location.hash = '';
  });

  it('scrolls to the decision named in the address once the log is read', async () => {
    serve([]);
    const scrolled: string[] = [];
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
      scrolled.push(this.id);
    });
    window.location.hash = `#decision-${ID}`;
    open();

    await waitFor(() => {
      expect(scrolled).toEqual([`decision-${ID}`]);
    });
    window.location.hash = '';
  });
});
