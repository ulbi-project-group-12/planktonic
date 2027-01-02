import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROJECT_CHANGED_EVENT,
  PROJECT_EXPECTED_VALUES_MAX,
  type UpdateProjectRequest,
  UpdateProjectRequestSchema,
} from '@app/contracts';
import { useChannelAccessEvents } from '@/entities/channel';
import { getProjectGetByKeyQueryKey, PAGE_CONFIRM_LIMIT_MS, sessionStore } from '@/shared/api';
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
import { ProjectEditor } from './project-editor';

const replace = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }));
vi.mock('socket.io-client', () => ({ io: vi.fn() }));

const URL = '/api/workspaces/team/projects/WEB';
const changed = { workspaceSlug: 'team', projectKey: 'WEB' };

let project: Record<string, unknown> & { name: string; description: string };
/** The saves that have reached the api, and the names and descriptions that they have replaced. */
let sent: UpdateProjectRequest[];
let replaced: string[];
/** What becomes of a save: stored and answered, stored without an answer, or not even looked at. */
let saves: 'good' | 'lost' | 'broken';
/** While set, a save waits for it on its way to the api. */
let onTheWay: Promise<void> | undefined;
let removeStyles: () => void;

/** The rule of the api (UL-1129): what is stored must be expected, or already the new text. */
function receive(body: UpdateProjectRequest) {
  sent.push(body);
  const { expected, ...texts } = UpdateProjectRequestSchema.parse(body);
  const changes = (['name', 'description'] as const).filter(
    (text) => texts[text] !== undefined && texts[text] !== project[text],
  );
  const isConflict = changes.some((text) => expected?.[text]?.includes(project[text]) === false);
  if (saves !== 'broken' && !isConflict) {
    replaced.push(...changes.map((text) => project[text]));
    project = { ...project, ...texts };
  }
  if (saves !== 'good') return HttpResponse.json(null, { status: 503 });
  const { id, key, name, description, canCreateChannel } = project;
  const answer = { id, key, name, description, canCreateChannel };
  return isConflict
    ? HttpResponse.json(
        {
          statusCode: 409,
          code: 'project.version_conflict',
          message: 'Changed',
          error: 'Conflict',
          project: answer,
        },
        { status: 409 },
      )
    : HttpResponse.json(answer);
}

/** Holds the saves on their way to the api until the returned function is called. */
function holdSaves() {
  let release!: () => void;
  onTheWay = new Promise<void>((resolve) => {
    release = resolve;
  });
  return release;
}

resetReconnectsAround();

beforeEach(() => {
  replace.mockClear();
  removeStyles = addVisibilityStyles();
  startTestSession();
  project = {
    id: '0198e99f-5b4d-7b3f-b58f-0e675c870001',
    key: 'WEB',
    name: 'Old name',
    description: 'Old description',
    canCreateChannel: true,
    canEditProject: true,
    memberRole: 'ADMIN',
    canManageMembers: true,
    canReadTasks: true,
    canLeaveProject: true,
  };
  sent = [];
  replaced = [];
  saves = 'good';
  onTheWay = undefined;
  server.use(
    http.get('*/api/workspaces/team/projects', () => HttpResponse.json([])),
    http.patch(`*${URL}`, async ({ request }) => {
      const body = (await request.json()) as UpdateProjectRequest;
      await onTheWay;
      return receive(body);
    }),
  );
});

afterEach(() => {
  removeStyles();
  vi.useRealTimers();
});

const open = () =>
  openReconnectingPage({
    ui: <ProjectEditor workspaceSlug="team" projectKey="WEB" />,
    useEvents: useChannelAccessEvents,
    parts: { project: { url: URL, body: () => project } },
    ready: 'Edit project',
  });
const field = (name: 'Name' | 'Description') => screen.getByLabelText<HTMLInputElement>(name);
const save = () => screen.getByRole('button', { name: 'Save' });

describe('the project settings after a reconnect (UL-1127)', () => {
  it.each(['broken', 'unreachable'] as const)(
    'hides the old values after a failed reread (%s) until one succeeds',
    async (mode) => {
      const page = await open();
      await page.lose(mode);
      expect(sees('Old name')).toBe(false);
      expect(sees('Old description')).toBe(false);
      expect(page.notices()).toHaveLength(1);
      expect(page.notices()[0]).toHaveTextContent('Couldn’t load the project');
      expect(save()).toBeDisabled();
      expect(isInView(screen.getByRole('link', { name: 'Cancel' }))).toBe(true);
      const before = page.api.reads.project;
      await wait(200);
      expect(page.api.reads.project).toBe(before);
      // A live event asks again, and says nothing by itself.
      page.hear(PROJECT_CHANGED_EVENT, changed);
      await page.settled();
      expect(sees('Old name')).toBe(false);

      const asked = page.api.reads.project;
      await page.bringBack();
      expect(page.api.reads.project).toBe(asked + 1);
      expect(sees('Old name')).toBe(true);
      expect(page.notices()).toHaveLength(0);
      expect(document.body).not.toHaveFocus();
    },
    15_000,
  );

  it('hides them after the limit without an answer, and changes nothing before it', async () => {
    const page = await open();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    page.setAll('held');
    page.reconnect();
    await act(() => vi.advanceTimersByTimeAsync(PAGE_CONFIRM_LIMIT_MS - 1500));
    expect(sees('Old name')).toBe(true);
    expect(save()).toBeEnabled();
    await act(() => vi.advanceTimersByTimeAsync(1600));
    expect(sees('Old name')).toBe(false);
    vi.useRealTimers();
    page.setAll('good');
    page.release();
    await page.settled();
    expect(sees('Old name')).toBe(true);
  }, 20_000);

  it('eight quick presses of Retry leave one read', async () => {
    const page = await open();
    await page.lose();
    page.setAll('held');
    const retry = within(page.notices()[0]!).getByRole('button', { name: 'Retry' });
    for (let press = 0; press < 8; press += 1) fireEvent.click(retry);
    await waitFor(() => {
      expect(page.api.running.project).toBe(1);
    });
    await wait(50);
    expect(page.api.running.project).toBe(1);
    expect(retry).toBeEnabled();
    page.setAll('good');
    page.release();
    await page.settled();
    expect(sees('Old name')).toBe(true);
  }, 15_000);

  it('the typed text stays with its focus and selection, and waits', async () => {
    const page = await open();
    const name = field('Name');
    await page.user.clear(name);
    await page.user.type(name, 'My own words');
    name.setSelectionRange(3, 6);
    await page.lose();
    expect(isInView(name)).toBe(true);
    expect(name).toHaveFocus();
    expect([name.value, name.selectionStart, name.selectionEnd]).toEqual(['My own words', 3, 6]);
    expect(isInView(field('Description'))).toBe(false);
    expect(sees('You can save once the page has loaded again')).toBe(true);
    await page.user.keyboard('{Enter}');
    const { project: reads } = page.api.reads;
    fireEvent.submit(name.closest('form')!);
    await wait(100);
    expect(page.api.reads.project).toBe(reads);
    expect(sent).toEqual([]);

    project = { ...project, description: 'Their description' };
    await page.bringBack('reconnect');
    expect(field('Name')).toBe(name);
    expect(name).toHaveValue('My own words');
    expect(field('Description')).toHaveValue('Their description');
    await page.user.click(save());
    await waitFor(() => {
      expect(replace).toHaveBeenCalledOnce();
    });
    expect(sent).toEqual([{ name: 'My own words', expected: { name: ['Old name'] } }]);
    expect(project.description).toBe('Their description');
  }, 15_000);

  it('a refusal stays one, and a later failure brings nothing back', async () => {
    const page = await open();
    await page.user.type(field('Name'), '!');
    await page.lose();
    page.setAll('refused');
    await page.pressRetry();
    await screen.findByText('Project not found');
    await page.lose();
    expect(document.body.innerHTML).not.toContain('Old ');
  }, 15_000);
});

describe('a save of the project settings next to a colleague’s (UL-1127, UL-1129)', () => {
  it('sends only what the person has changed, in one request', async () => {
    const page = await open();
    await page.user.type(field('Name'), ' of mine');
    project = { ...project, description: 'Their description' };
    // Neither a read before the save nor one after it is waited for.
    page.setAll('held');
    await page.user.click(save());
    await waitFor(() => {
      expect(replace).toHaveBeenCalledOnce();
    });
    expect(sent).toEqual([{ name: 'Old name of mine', expected: { name: ['Old name'] } }]);
    expect(project.description).toBe('Their description');
    // The answer has the colleague's text too.
    expect(page.queryClient.getQueryData(getProjectGetByKeyQueryKey('team', 'WEB'))).toMatchObject({
      name: 'Old name of mine',
      description: 'Their description',
    });
  });

  it('asks about a change that the colleague saves while the own save is on its way', async () => {
    const page = await open();
    const arrive = holdSaves();
    await page.user.type(field('Description'), ' and mine');
    await page.user.click(save());
    await waitFor(() => {
      expect(page.queryClient.isMutating()).toBe(1);
    });
    await page.settled();
    project = { ...project, description: 'Their description' };
    arrive();
    expect(await screen.findByRole('dialog')).toHaveTextContent('Their description');
    expect(project.description).toBe('Their description');
    expect(replace).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue('Old description and mine')).toHaveAttribute(
      'name',
      'description',
    );
  });

  it('a conflict whose answer cannot be read is a failed save', async () => {
    const page = await open();
    server.use(http.patch(`*${URL}`, () => HttpResponse.text('', { status: 409 }), { once: true }));
    await page.user.type(field('Name'), ' of mine');
    await page.user.click(save());
    expect(await screen.findByText('Couldn’t save the project')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(field('Name')).toHaveValue('Old name of mine');
  });

  it('sends nothing when nothing has been changed', async () => {
    const page = await open();
    // Typed and taken back.
    await page.user.type(field('Name'), '!{Backspace}');
    project = { ...project, name: 'Their name' };
    await page.user.click(save());
    expect(replace).toHaveBeenCalledOnce();
    await page.settled();
    expect(sent).toEqual([]);
  });

  const conflict = async () => {
    const page = await open();
    await page.user.type(field('Description'), ' and mine');
    project = { ...project, name: 'Their name', description: 'Their description' };
    await page.user.click(save());
    const window = await screen.findByRole('dialog');
    expect(replaced).toEqual([]);
    expect(replace).not.toHaveBeenCalled();
    // From here on, what follows the question.
    sent = [];
    expect(window).toHaveTextContent('Their description');
    expect(window).toHaveTextContent('Old description and mine');
    // Only what both have changed.
    expect(window).not.toHaveTextContent('Their name');
    return { page, window: within(window) };
  };

  it('asks before it replaces what both have changed, and then saves', async () => {
    const { page, window } = await conflict();
    await page.user.click(window.getByRole('button', { name: 'Save mine' }));
    await waitFor(() => {
      expect(replace).toHaveBeenCalledOnce();
    });
    expect(sent).toEqual([
      {
        description: 'Old description and mine',
        expected: { description: ['Old description', 'Their description'] },
      },
    ]);
    expect(project.name).toBe('Their name');
  });

  it('asks again when the colleague has changed it once more meanwhile', async () => {
    const { page, window } = await conflict();
    project = { ...project, description: 'Their second description' };
    await page.user.click(window.getByRole('button', { name: 'Save mine' }));
    await waitFor(() => {
      expect(screen.getByRole('dialog')).toHaveTextContent('Their second description');
    });
    expect(replaced).toEqual([]);
  });

  it('keeps theirs when asked to, and drops the own text', async () => {
    const { page, window } = await conflict();
    await page.user.click(window.getByRole('button', { name: 'Keep theirs' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(field('Description')).toHaveValue('Their description');
    expect(field('Name')).toHaveValue('Their name');
    expect(sent).toEqual([]);
  });

  it('goes back to the text, which is still a conflict, when the window is closed', async () => {
    const { page } = await conflict();
    await page.user.keyboard('{Escape}');
    expect(field('Description')).toHaveValue('Old description and mine');
    await page.user.type(field('Description'), '!');
    await page.user.click(save());
    expect(await screen.findByRole('dialog')).toHaveTextContent('Their description');
    expect(replaced).toEqual([]);
  });

  it('the window hides their text and waits when the page is not confirmed', async () => {
    const { page, window } = await conflict();
    await page.lose();
    expect(sees('Their description')).toBe(false);
    expect(sees('Old description and mine')).toBe(true);
    expect(window.getByRole('button', { name: 'Save mine' })).toBeDisabled();
    expect(window.getByRole('button', { name: 'Keep theirs' })).toBeDisabled();
    project = { ...project, description: 'Their newest description' };
    await page.bringBack('reconnect');
    // What the person reads stays, and a yes is a yes to that only.
    expect(screen.getByRole('dialog')).toHaveTextContent('Their description');
    expect(sees('Their description')).toBe(true);
    await page.user.click(window.getByRole('button', { name: 'Save mine' }));
    await waitFor(() => {
      expect(screen.getByRole('dialog')).toHaveTextContent('Their newest description');
    });
    expect(replaced).toEqual([]);
    await page.user.click(screen.getByRole('button', { name: 'Save mine' }));
    await waitFor(() => {
      expect(replaced).toEqual(['Their newest description']);
    });
  }, 15_000);

  it('the open window does not change when the colleague takes the change back', async () => {
    const { page, window } = await conflict();
    project = { ...project, description: 'Old description' };
    await page.bringBack('reconnect');
    expect(screen.getByRole('dialog')).toHaveTextContent('Their description');
    await page.user.click(window.getByRole('button', { name: 'Save mine' }));
    await waitFor(() => {
      expect(replace).toHaveBeenCalledOnce();
    });
    expect(sent).toEqual([
      {
        description: 'Old description and mine',
        expected: { description: ['Old description', 'Their description'] },
      },
    ]);
    expect(project.name).toBe('Their name');
  }, 15_000);

  it('“Keep theirs” takes the newest text, not the one shown', async () => {
    const { page, window } = await conflict();
    project = { ...project, description: 'Their newest description' };
    await page.bringBack('reconnect');
    await page.user.click(window.getByRole('button', { name: 'Keep theirs' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(field('Description')).toHaveValue('Their newest description');
  }, 15_000);

  it('nothing can be typed while a save is on its way or has succeeded, only after a failure', async () => {
    const page = await open();
    await page.user.type(field('Name'), '!');
    const name = field('Name');
    saves = 'broken';
    const arrive = holdSaves();
    await page.user.keyboard('{Enter}');
    await waitFor(() => {
      expect(page.queryClient.isMutating()).toBe(1);
    });
    await page.user.type(name, ' lost?');
    await page.user.type(field('Description'), ' lost?');
    expect(name).toHaveValue('Old name!');
    expect(field('Description')).toHaveValue('Old description');
    arrive();
    await screen.findByText('Couldn’t save the project');
    await page.user.type(name, '!');
    expect(name).toHaveValue('Old name!!');
    saves = 'good';
    await page.user.click(save());
    await waitFor(() => {
      expect(replace).toHaveBeenCalledOnce();
    });
    // The page is being left.
    await page.user.type(name, ' lost?');
    expect(name).toHaveValue('Old name!!');
  });

  it('their text is not replaced by a read that was asked before it', async () => {
    const page = await open();
    await page.user.type(field('Description'), ' and mine');
    let answer!: () => void;
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const before = project;
    server.use(
      http.get(
        `*${URL}`,
        async () => {
          await held;
          return HttpResponse.json(before);
        },
        { once: true },
      ),
    );
    page.hear(PROJECT_CHANGED_EVENT, changed);
    await wait(50);
    project = { ...project, description: 'Their description' };
    await page.user.click(save());
    expect(await screen.findByRole('dialog')).toHaveTextContent('Their description');
    answer();
    await page.settled();
    expect(screen.getByRole('dialog')).toHaveTextContent('Their description');
    await page.user.click(screen.getByRole('button', { name: 'Keep theirs' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(field('Description')).toHaveValue('Their description');
  });

  it('“Keep theirs” takes the text of the answer when nothing can be read after it', async () => {
    const page = await open();
    await page.user.type(field('Description'), ' and mine');
    project = { ...project, description: 'Their description' };
    page.setAll('broken');
    await page.user.click(save());
    await page.user.click(await screen.findByRole('button', { name: 'Keep theirs' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    await page.settled();
    expect(field('Description')).toHaveValue('Their description');
  });

  it('the same text from both is no conflict', async () => {
    const page = await open();
    await page.user.type(field('Name'), ' two');
    project = { ...project, name: 'Old name two' };
    await page.user.click(save());
    await waitFor(() => {
      expect(replace).toHaveBeenCalledOnce();
    });
    expect(replaced).toEqual([]);
  });

  it('a save whose answer was lost can be sent again, and changes nothing more', async () => {
    const page = await open();
    await page.user.type(field('Name'), ' of mine');
    saves = 'lost';
    await page.user.click(save());
    expect(await screen.findByText('Couldn’t save the project')).toBeInTheDocument();
    expect(field('Name')).toHaveValue('Old name of mine');
    saves = 'good';
    await page.user.click(save());
    await waitFor(() => {
      expect(replace).toHaveBeenCalledOnce();
    });
    expect(replaced).toEqual(['Old name']);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it.each([
    ['changed further', 'Old name, mine too'],
    ['taken back', 'Old name'],
  ])('a text whose save lost its answer is not a colleague’s when it is %s', async (_how, text) => {
    const page = await open();
    await page.user.type(field('Name'), ', mine');
    saves = 'lost';
    await page.user.click(save());
    await screen.findByText('Couldn’t save the project');
    saves = 'good';
    await page.user.clear(field('Name'));
    await page.user.type(field('Name'), text);
    await page.user.click(save());
    await waitFor(() => {
      expect(replace).toHaveBeenCalledOnce();
    });
    expect(project.name).toBe(text);
  });

  /** The next save is refused before the api has looked at it. */
  const refuseNextSave = {
    'a limit': () => {
      server.use(
        http.patch(`*${URL}`, () => HttpResponse.json(null, { status: 429 }), { once: true }),
      );
    },
    'a session that could not be refreshed': () => {
      server.use(
        http.patch(`*${URL}`, () => HttpResponse.json(null, { status: 401 }), { once: true }),
        http.post('*/api/auth/refresh', () => HttpResponse.json(null, { status: 503 })),
      );
    },
  };
  const refusals = Object.keys(refuseNextSave) as (keyof typeof refuseNextSave)[];

  it.each(refusals)('a text that was refused by %s does not count as sent', async (why) => {
    const page = await open();
    await page.user.clear(field('Name'));
    await page.user.type(field('Name'), 'Same words');
    refuseNextSave[why]();
    await page.user.click(save());
    await screen.findByText('Couldn’t save the project');
    expect(sent).toEqual([]);
    // The colleague's own, by chance the same as the one that was never stored.
    project = { ...project, name: 'Same words' };
    await page.user.type(field('Name'), ' and more');
    await page.user.click(save());
    expect(await screen.findByRole('dialog')).toHaveTextContent('Same words');
    expect(replaced).toEqual([]);
  });

  it.each(refusals)('a text that was refused by %s and is taken back is no change', async (why) => {
    const page = await open();
    await page.user.type(field('Name'), '!');
    refuseNextSave[why]();
    await page.user.click(save());
    await screen.findByText('Couldn’t save the project');
    project = { ...project, name: 'Their name' };
    await page.user.type(field('Name'), '{Backspace}');
    await page.user.type(field('Description'), ' and mine');
    await page.user.click(save());
    await waitFor(() => {
      expect(replace).toHaveBeenCalledOnce();
    });
    expect(sent).toEqual([
      { description: 'Old description and mine', expected: { description: ['Old description'] } },
    ]);
    expect(project.name).toBe('Their name');
  });

  it('after many lost answers names as many texts as the api takes, and asks about the rest', async () => {
    await open();
    saves = 'broken';
    const press = async (text: string) => {
      fireEvent.change(field('Name'), { target: { value: text } });
      const before = sent.length;
      fireEvent.click(save());
      await waitFor(() => {
        expect(sent).toHaveLength(before + 1);
      });
      await screen.findByText('Couldn’t save the project');
    };
    for (let time = 0; time < PROJECT_EXPECTED_VALUES_MAX + 2; time += 1) {
      await press(`Name ${String(time)}`);
    }
    // The same one again takes no place.
    for (let time = 0; time < 2; time += 1) {
      await press(`Name ${String(PROJECT_EXPECTED_VALUES_MAX + 1)}`);
    }
    const expected = sent.at(-1)?.expected?.name;
    expect(expected).toHaveLength(PROJECT_EXPECTED_VALUES_MAX);
    expect(new Set(expected).size).toBe(PROJECT_EXPECTED_VALUES_MAX);
    expect(expected?.[0]).toBe('Old name');
    expect(expected?.at(-1)).toBe(`Name ${String(PROJECT_EXPECTED_VALUES_MAX + 1)}`);
    saves = 'good';
    project = { ...project, name: 'Name 0' };
    fireEvent.change(field('Name'), { target: { value: 'The last' } });
    fireEvent.click(save());
    expect(await screen.findByRole('dialog')).toHaveTextContent('NowName 0');
    expect(replaced).toEqual([]);
  });

  it('a lost text that was sent again is among the newest, and is not asked about', async () => {
    const page = await open();
    saves = 'broken';
    const send = async (text: string) => {
      const before = sent.length;
      fireEvent.change(field('Name'), { target: { value: text } });
      fireEvent.click(save());
      await waitFor(() => {
        expect(sent).toHaveLength(before + 1);
      });
      await waitFor(() => {
        expect(page.queryClient.isMutating()).toBe(0);
      });
    };
    // With the one the person began from, as many as the api takes.
    for (let time = 1; time < PROJECT_EXPECTED_VALUES_MAX; time += 1) {
      await send(`Name ${String(time)}`);
    }
    saves = 'lost';
    await send('Name 1');
    saves = 'broken';
    await send('One more');
    expect(project.name).toBe('Name 1');
    saves = 'good';
    await send('The last');
    expect(sent.at(-1)?.expected?.name).toEqual([
      'Old name',
      ...Array.from({ length: PROJECT_EXPECTED_VALUES_MAX - 3 }, (_, i) => `Name ${String(i + 3)}`),
      'Name 1',
      'One more',
    ]);
    expect(project.name).toBe('The last');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('closing the window over a hidden form leaves the focus on Retry, and then on the title', async () => {
    const { page } = await conflict();
    await page.lose();
    await page.user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus();
    await page.bringBack();
    expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();
  }, 15_000);

  it('says so when the project has gone by then', async () => {
    const page = await open();
    await page.user.type(field('Name'), ' of mine');
    page.setAll('refused');
    server.use(
      http.patch(`*${URL}`, () =>
        HttpResponse.json({ code: 'project.not_found', message: 'no' }, { status: 404 }),
      ),
    );
    await page.user.click(save());
    expect(await screen.findByText('Project not found')).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain('Old ');
  });

  it.each([200, 403, 409])(
    'its late answer (%i) does nothing for the next person',
    async (status) => {
      const page = await open();
      let answer!: () => void;
      const held = new Promise<void>((resolve) => {
        answer = resolve;
      });
      server.use(
        http.patch(`*${URL}`, async () => {
          sent.push({});
          await held;
          if (status === 403) {
            return HttpResponse.json(
              { code: 'project.update_forbidden', message: 'no' },
              { status },
            );
          }
          const { id, key, description, canCreateChannel } = project;
          const answer = { id, key, name: 'Told to the first', description, canCreateChannel };
          return HttpResponse.json(
            status === 200
              ? answer
              : {
                  statusCode: 409,
                  code: 'project.version_conflict',
                  message: 'Changed',
                  error: 'Conflict',
                  project: answer,
                },
            { status },
          );
        }),
      );
      await page.user.type(field('Name'), ' of mine');
      await page.user.click(save());
      await waitFor(() => {
        expect(sent).toHaveLength(1);
      });
      act(() => {
        sessionStore.setState({ accessToken: undefined });
        sessionStore.setState({ accessToken: 'next' });
      });
      page.queryClient.setQueryData(getProjectGetByKeyQueryKey('team', 'WEB'), project);
      const { project: reads } = page.api.reads;
      // A read would hide what the answer has written.
      page.setAll('held');
      answer();
      await wait(100);
      expect(
        page.queryClient.getQueryData(getProjectGetByKeyQueryKey('team', 'WEB')),
      ).toMatchObject({
        name: 'Old name',
      });
      expect(page.api.reads.project).toBe(reads);
      expect(document.body.innerHTML).not.toContain('Told to the first');
    },
  );
});

describe('the project settings in any order of reconnects, failures, edits and saves', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])(
    'shows only what is confirmed, keeps the text and replaces nothing unseen (seed %i)',
    async (seed) => {
      const page = await open();
      const next = seededRandom(seed);
      const pick = <T,>(items: readonly T[]) => items[Math.floor(next() * items.length)]!;
      let typed = '';
      let theirs = project.description;
      const log: string[] = [];
      const steps: Record<string, () => void | Promise<void>> = {
        break: () => {
          page.setAll(pick(['broken', 'unreachable'] as const));
        },
        mend: () => {
          page.setAll('good');
        },
        reconnect: () => {
          page.reconnect();
        },
        retry: () => {
          const [notice] = page.notices();
          if (notice) fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }));
        },
        event: () => {
          page.hear(PROJECT_CHANGED_EVENT, changed);
        },
        // The name is the person's, the description a colleague's.
        type: () => {
          typed = `Name ${String(log.length)}`;
          fireEvent.change(field('Name'), { target: { value: typed } });
        },
        theirs: () => {
          theirs = `Text ${String(log.length)}`;
          project = { ...project, description: theirs };
        },
        save: () => {
          fireEvent.click(save());
        },
        loseSaves: () => {
          saves = pick(['good', 'lost', 'broken'] as const);
        },
      };
      for (let step = 0; step < 30; step += 1) {
        const name = pick(Object.keys(steps));
        log.push(name);
        await steps[name]!();
        if (next() < 0.3) continue;
        await page.settled();
        await waitFor(() => {
          expect(page.queryClient.isMutating()).toBe(0);
        });
        await page.settled();
        const where = `seed ${String(seed)}: ${log.join(', ')}`;
        // Nothing of a colleague's is ever replaced, and no save brings an old text back.
        expect(project.description, where).toBe(theirs);
        const isConfirmed = page.api.confirmed.project;
        expect(isInView(field('Description')), where).toBe(isConfirmed);
        expect(page.notices().length, where).toBe(isConfirmed ? 0 : 1);
        expect((save() as HTMLButtonElement).disabled, where).toBe(!isConfirmed);
        if (typed !== '') {
          expect(field('Name'), where).toHaveValue(typed);
          expect(isInView(field('Name')), where).toBe(true);
        }
        expect(page.api.running.project, where).toBe(0);
      }
    },
    30_000,
  );
});

describe('one text that both change, in any order of edits, saves, lost answers and failed reads', () => {
  // 12 and 26 found a text that was never sent and yet counted as sent.
  it.each([1, 2, 3, 4, 5, 6, 12, 26])(
    'nothing the person has not seen is replaced, nothing else is asked (seed %i)',
    async (seed) => {
      const page = await open();
      const next = seededRandom(seed);
      const pick = <T,>(items: readonly T[]) => items[Math.floor(next() * items.length)]!;
      // Few, so that both often write the same.
      const words = ['One', 'Two', 'Three'] as const;
      /** The names the person began from, agreed to replace, sent or found saved. */
      let seen: string[] = [];
      const wrong: string[] = [];
      /** A name that the colleague saves while the next save is on its way. */
      let overtaking: string | undefined;
      server.use(
        http.patch(`*${URL}`, async ({ request }) => {
          const body = (await request.json()) as UpdateProjectRequest;
          if (overtaking !== undefined) project = { ...project, name: overtaking };
          overtaking = undefined;
          const before = replaced.length;
          const answer = receive(body);
          for (const name of replaced.slice(before)) {
            if (!seen.includes(name)) wrong.push(`${name} > ${String(body.name)}`);
          }
          if (answer.status !== 409) seen.push(body.name!);
          return answer;
        }),
      );
      const window = () => screen.queryByRole('dialog');
      // The window has a part with the same name.
      const nameField = () =>
        screen.getByLabelText<HTMLInputElement>('Name', { selector: 'input' });
      /** Their name in the open window: what was stored when it opened. */
      let asked = '';
      const pressed: string[] = [];
      const log: string[] = [];
      const steps: Record<string, () => void> = {
        reads: () => {
          page.setAll(pick(['good', 'good', 'broken', 'unreachable'] as const));
        },
        saves: () => {
          saves = pick(['good', 'lost', 'broken'] as const);
        },
        reconnect: () => {
          page.reconnect();
        },
        type: () => {
          if (window()) return;
          const input = nameField();
          const word = pick(words);
          if (input.value === word) return;
          if (seen.length === 0) seen = [input.value];
          fireEvent.change(input, { target: { value: word } });
        },
        theirs: () => {
          project = { ...project, name: pick(words) };
        },
        overtake: () => {
          overtaking = pick(words);
        },
        save: () => {
          if (window()) return;
          pressed.push('save');
          fireEvent.click(save());
        },
        answer: () => {
          const shown = window();
          if (!shown) return;
          const isMine = next() < 0.5;
          const button = within(shown).getByRole<HTMLButtonElement>('button', {
            name: isMine ? 'Save mine' : 'Keep theirs',
          });
          if (button.disabled) return;
          seen = isMine ? [...seen, asked] : [];
          pressed.push('answer');
          fireEvent.click(button);
        },
      };
      for (let step = 0; step < 40; step += 1) {
        const name = pick([
          ...Object.keys(steps),
          'type',
          'type',
          'theirs',
          'save',
          'save',
          'save',
        ]);
        pressed.length = 0;
        steps[name]!();
        log.push(name);
        await page.settled();
        await waitFor(() => {
          expect(page.queryClient.isMutating()).toBe(0);
        });
        await page.settled();
        const where = `seed ${String(seed)}: ${log.join(', ')}`;
        expect(wrong, where).toEqual([]);
        const shown = window();
        if (!shown) continue;
        if (pressed.length > 0) {
          expect(seen, where).not.toContain(project.name);
          asked = project.name;
        }
        expect(shown, where).toHaveTextContent(`Now${asked}`);
      }
    },
    30_000,
  );
});
