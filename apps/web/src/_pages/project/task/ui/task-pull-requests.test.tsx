import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { io } from 'socket.io-client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHANNEL_REMOVED_EVENT,
  PROJECT_REMOVED_EVENT,
  TASK_PULL_REQUESTS_CHANGED_EVENT,
} from '@app/contracts';
import { useChannelAccessEvents } from '@/entities/channel';
import { type TaskPullRequest, useTaskRealtimeEvents } from '@/entities/task';
import { getSocket, resetConnectionStore, resetSocket, sessionStore } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { TaskPullRequests } from './task-pull-requests';

vi.mock('socket.io-client', () => ({ io: vi.fn() }));

const project = { workspaceSlug: 'acme', projectKey: 'WEB' };
const URL = '/api/workspaces/acme/projects/WEB/tasks/WEB-12/pull-requests';
const EMPTY = /^No pull requests to show\./;
const FAILED = 'Couldn’t load the pull requests.';
const CHANNEL = '0198e99f-5b4d-7b3f-b58f-0e675c876ec9';

const pullRequest = (change: Partial<TaskPullRequest> = {}): TaskPullRequest => ({
  id: `id-${String(change.number ?? 7)}`,
  number: 7,
  title: 'WEB-12 Sign in',
  url: 'https://github.com/acme/web/pull/7',
  authorLogin: 'octocat',
  state: 'OPEN',
  ciState: 'SUCCESS',
  reviewState: null,
  reviewRequested: 0,
  source: 'TITLE',
  drives: true,
  manual: false,
  ...change,
});

type Handler = (...args: unknown[]) => void;

function emitter() {
  const listeners = new Map<string, Set<Handler>>();
  return {
    on(event: string, listener: Handler) {
      listeners.set(event, (listeners.get(event) ?? new Set<Handler>()).add(listener));
    },
    off(event: string, listener: Handler) {
      listeners.get(event)?.delete(listener);
    },
    emit(event: string, ...args: unknown[]) {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(...args);
    },
  };
}

/** The app's own listeners, as `ApiProviders` attaches them. */
function LiveEvents() {
  useChannelAccessEvents();
  useTaskRealtimeEvents();
  return null;
}

/** Each read is answered by hand, in any order. */
function open() {
  const transport = {
    ...emitter(),
    io: emitter(),
    connected: true,
    active: true,
    connect: vi.fn(),
    disconnect: vi.fn(),
  };
  vi.mocked(io).mockImplementation((() => transport) as unknown as typeof io);
  const reads: ((answer: TaskPullRequest[] | number) => void)[] = [];
  server.use(
    http.get(URL, async () => {
      const answer = await new Promise<TaskPullRequest[] | number>((resolve) => {
        reads.push(resolve);
      });
      return typeof answer === 'number'
        ? HttpResponse.json({ statusCode: answer, message: 'error' }, { status: answer })
        : HttpResponse.json({ pullRequests: answer });
    }),
  );
  getSocket();
  sessionStore.setState({ accessToken: 'token' });
  renderWithApi(
    <>
      <LiveEvents />
      <TaskPullRequests {...project} taskKey="WEB-12" />
    </>,
  );
  const emit = (event: string, payload?: unknown) => {
    act(() => {
      transport.emit(event, payload);
    });
  };
  const read = async (count: number) => {
    await waitFor(() => {
      expect(reads).toHaveLength(count);
    });
  };
  return {
    reads,
    emit,
    read,
    changed: (taskKeys: string[] | null, of: object = project) => {
      emit(TASK_PULL_REQUESTS_CHANGED_EVENT, { ...of, taskKeys });
    },
    /** Answers the first read, or the one that replaced it when the app subscribed. */
    async show(...answer: TaskPullRequest[]) {
      await waitFor(() => {
        expect(reads.length).toBeGreaterThan(0);
      });
      await settle();
      for (const answerRead of reads.splice(0)) answerRead(answer);
      if (answer[0]) await screen.findByRole('link', { name: new RegExp(answer[0].title) });
      else await screen.findByText(EMPTY);
    },
  };
}

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)));
const shown = () => screen.queryByRole('link');

beforeEach(() => {
  sessionStore.setState({ accessToken: undefined });
  resetConnectionStore();
  resetSocket();
});

describe('TaskPullRequests (UL-333)', () => {
  it('shows the block while it loads, then every pull request with a safe link', async () => {
    const { show } = open();
    expect(screen.getByRole('status', { name: 'Loading pull requests…' })).toBeInTheDocument();
    await show(
      pullRequest({ reviewState: 'APPROVED' }),
      pullRequest({ number: 9, title: 'Docs', drives: false, state: 'MERGED', ciState: 'NEUTRAL' }),
    );
    const block = screen.getByRole('region', { name: 'Pull requests' });
    expect(within(block).getByRole('heading', { name: 'Pull requests' })).toBeInTheDocument();
    const [first, second] = within(block).getAllByRole('listitem');
    const link = within(first!).getByRole('link');
    expect(link).toHaveAttribute('href', 'https://github.com/acme/web/pull/7');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(link).toHaveAttribute('target', '_blank');
    expect(first).not.toHaveTextContent('Only mentions the task');
    // The common result of the checks, never a list of them; the verdict; who is asked.
    for (const word of ['#7', 'Open', 'Checks passed', 'Approved']) {
      expect(first).toHaveTextContent(word);
    }
    for (const word of ['#9', 'Merged', 'Checks: no result']) {
      expect(second).toHaveTextContent(word);
    }
    expect(second).not.toHaveTextContent('Checks passed');
    expect(second).toHaveTextContent('Only mentions the task and doesn’t move it.');
  });

  it('makes no link of an address outside GitHub', async () => {
    const { read, reads } = open();
    await read(1);
    await settle();
    for (const answer of reads.splice(0)) answer([pullRequest({ url: 'javascript:alert(1)' })]);
    expect(await screen.findByText(/WEB-12 Sign in/)).toBeInTheDocument();
    expect(shown()).not.toBeInTheDocument();
  });

  it('does not say whether something is hidden when the list is empty', async () => {
    const { show } = open();
    await show();
    expect(screen.getByText(EMPTY)).toHaveTextContent(
      'Pull requests that name WEB-12 appear here when a GitHub repository is connected and you can see it.',
    );
  });

  it('reads again on the signal of its task only', async () => {
    const { changed, show, read, reads } = open();
    await show(pullRequest());
    changed(['WEB-1', 'WEB-120']);
    changed(['WEB-12'], { ...project, projectKey: 'APP' });
    changed(null, { ...project, workspaceSlug: 'other' });
    changed(null, { ...project, projectKey: 'APP' });
    await settle();
    expect(reads).toHaveLength(0);
    changed(['WEB-1', 'WEB-12']);
    await read(1);
    // What was loaded stays meanwhile.
    expect(shown()).toBeInTheDocument();
    reads[0]!([pullRequest({ title: 'Renamed' })]);
    expect(await screen.findByRole('link', { name: 'Renamed' })).toBeInTheDocument();
  });

  it('ignores an invalid signal with a warning', async () => {
    const { changed, show, reads } = open();
    await show(pullRequest());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    changed([]);
    await settle();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'task:pull-requests:changed: ignored an invalid payload',
      expect.anything(),
    );
    warn.mockRestore();
    expect(reads).toHaveLength(0);
    expect(shown()).toBeInTheDocument();
  });

  it('asks at most once more for a series of signals, and drops the answer from before them', async () => {
    const { changed, show, read, reads } = open();
    await show(pullRequest());
    changed(['WEB-12']);
    await read(1);
    for (let i = 0; i < 3; i += 1) {
      changed(['WEB-12']);
      await settle();
    }
    expect(reads).toHaveLength(1);
    reads[0]!([pullRequest({ title: 'Older' })]);
    await read(2);
    reads[1]!([pullRequest({ title: 'Newest' })]);
    expect(await screen.findByRole('link', { name: 'Newest' })).toBeInTheDocument();
    await settle();
    expect(reads).toHaveLength(2);
  });

  it.each<[string, (test: ReturnType<typeof open>) => void]>([
    [
      'the connection changed',
      ({ changed }) => {
        changed(null);
      },
    ],
    [
      'the person lost a channel',
      ({ emit }) => {
        emit(CHANNEL_REMOVED_EVENT, { channelIds: [CHANNEL] });
      },
    ],
  ])('hides everything at once when %s, until a later read succeeds', async (_, happen) => {
    const test = open();
    const { show, read, reads, changed } = test;
    await show(pullRequest());
    // Asked before the loss, answered after it.
    changed(['WEB-12']);
    await read(1);
    happen(test);
    await waitFor(() => {
      expect(shown()).not.toBeInTheDocument();
    });
    await read(2);
    reads[0]!([pullRequest({ title: 'Too late' })]);
    await settle();
    expect(shown()).not.toBeInTheDocument();
    reads[1]!([]);
    expect(await screen.findByText(EMPTY)).toBeInTheDocument();
  });

  it('drops the answer of a first load asked before the connection changed', async () => {
    const { changed, read, reads } = open();
    await read(1);
    await settle();
    const before = reads.length;
    changed(null);
    await read(before + 1);
    for (const answer of reads.slice(0, before)) answer([pullRequest()]);
    await settle();
    expect(shown()).not.toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Loading pull requests…' })).toBeInTheDocument();
    reads[before]!([]);
    expect(await screen.findByText(EMPTY)).toBeInTheDocument();
  });

  it.each([403, 404, 500])(
    'shows nothing of the block after a %s, and Retry asks again',
    async (status) => {
      const { changed, show, read, reads } = open();
      await show(pullRequest());
      changed(['WEB-12']);
      await read(1);
      reads[0]!(status);
      expect(await screen.findByText(FAILED)).toBeInTheDocument();
      expect(shown()).not.toBeInTheDocument();

      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await read(2);
      expect(shown()).not.toBeInTheDocument();
      reads[1]!([pullRequest({ title: 'Back' })]);
      expect(await screen.findByRole('link', { name: 'Back' })).toBeInTheDocument();
    },
  );

  // jsdom lays nothing out: the classes are the contract here.
  it('keeps one height while it loads, empty, full and failed, so nothing below it moves', async () => {
    const { changed, read, reads } = open();
    const slot = () => screen.getByRole('region', { name: 'Pull requests' }).children[1];
    const keeps = () => {
      expect(slot()).toHaveClass('h-52', 'sm:h-40');
    };
    keeps();
    await read(1);
    await settle();
    for (const answer of reads.splice(0)) answer([]);
    await screen.findByText(EMPTY);
    keeps();
    changed(['WEB-12']);
    await read(1);
    reads.splice(0)[0]!([pullRequest(), pullRequest({ number: 8 }), pullRequest({ number: 9 })]);
    expect(await screen.findAllByRole('listitem')).toHaveLength(3);
    keeps();
    // The rest scrolls inside, by the keyboard too.
    const list = screen.getByRole('list');
    expect(list).toHaveAttribute('tabindex', '0');
    // The fade is on the list, so it would cut off a ring of its own.
    expect(list.className).toMatch(/mask-/);
    expect(list.className).not.toMatch(/ring-/);
    expect(slot()).toHaveClass('has-[>ul:focus-visible]:ring-3');
    changed(['WEB-12']);
    await read(1);
    reads[0]!(500);
    await screen.findByText(FAILED);
    keeps();
  });

  it('shows nothing once the person is out of the project', async () => {
    const { emit, show, read, reads } = open();
    await show(pullRequest());
    emit(PROJECT_REMOVED_EVENT, project);
    await read(1);
    reads[0]!(404);
    expect(await screen.findByText(FAILED)).toBeInTheDocument();
    expect(shown()).not.toBeInTheDocument();
  });

  it('makes up for a signal missed while offline', async () => {
    const { emit, show, read, reads } = open();
    await show(pullRequest());
    emit('disconnect', 'transport close');
    emit('connect');
    await read(1);
    reads[0]!([pullRequest({ title: 'Merged meanwhile' })]);
    expect(await screen.findByRole('link', { name: 'Merged meanwhile' })).toBeInTheDocument();
  });
});
