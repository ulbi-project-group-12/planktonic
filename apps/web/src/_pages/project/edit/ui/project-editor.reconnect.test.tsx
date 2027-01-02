import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROJECT_CHANGED_EVENT } from '@app/contracts';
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
let sent: { name: string; description: string }[];
/** What becomes of a save: stored and answered, stored without an answer, or refused. */
let saves: 'good' | 'lost' | 'broken';
let removeStyles: () => void;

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
  saves = 'good';
  server.use(
    http.get('*/api/workspaces/team/projects', () => HttpResponse.json([])),
    http.patch(`*${URL}`, async ({ request }) => {
      const body = (await request.json()) as (typeof sent)[number];
      sent.push(body);
      if (saves !== 'broken') project = { ...project, ...body };
      if (saves !== 'good') return HttpResponse.json(null, { status: 503 });
      return HttpResponse.json(project);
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
    expect(sent).toEqual([{ name: 'My own words', description: 'Their description' }]);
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

describe('a save of the project settings next to a colleague’s (UL-1127)', () => {
  it('leaves alone what the person has not changed, also when nothing was read meanwhile', async () => {
    const page = await open();
    await page.user.type(field('Name'), ' of mine');
    project = { ...project, description: 'Their description' };
    await page.user.click(save());
    await waitFor(() => {
      expect(replace).toHaveBeenCalledOnce();
    });
    expect(sent).toEqual([{ name: 'Old name of mine', description: 'Their description' }]);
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
    expect(sent).toEqual([]);
    expect(replace).not.toHaveBeenCalled();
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
    expect(sent).toEqual([{ name: 'Their name', description: 'Old description and mine' }]);
  });

  it('asks again when the colleague has changed it once more meanwhile', async () => {
    const { page, window } = await conflict();
    project = { ...project, description: 'Their second description' };
    await page.user.click(window.getByRole('button', { name: 'Save mine' }));
    await waitFor(() => {
      expect(screen.getByRole('dialog')).toHaveTextContent('Their second description');
    });
    expect(sent).toEqual([]);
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
    expect(sent).toEqual([]);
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
    expect(sent).toEqual([]);
    await page.user.click(screen.getByRole('button', { name: 'Save mine' }));
    await waitFor(() => {
      expect(sent).toHaveLength(1);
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
    expect(sent).toEqual([{ name: 'Their name', description: 'Old description and mine' }]);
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
    page.setAll('held');
    await page.user.keyboard('{Enter}');
    await waitFor(() => {
      expect(page.api.running.project).toBe(1);
    });
    await page.user.type(name, ' lost?');
    await page.user.type(field('Description'), ' lost?');
    expect(name).toHaveValue('Old name!');
    expect(field('Description')).toHaveValue('Old description');
    page.setAll('broken');
    page.release();
    await screen.findByText('Couldn’t save the project');
    await page.user.type(name, '!');
    expect(name).toHaveValue('Old name!!');
    page.setAll('good');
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
  });

  it('the same text from both is no conflict', async () => {
    const page = await open();
    await page.user.type(field('Name'), ' two');
    project = { ...project, name: 'Old name two' };
    await page.user.click(save());
    await waitFor(() => {
      expect(replace).toHaveBeenCalledOnce();
    });
    expect(sent).toEqual([]);
  });

  it('a save whose answer was lost is not sent twice', async () => {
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
    expect(sent).toHaveLength(1);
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

  it('a text that only the read before the save has failed for was not sent', async () => {
    const page = await open();
    await page.user.clear(field('Name'));
    await page.user.type(field('Name'), 'Same words');
    page.setAll('broken');
    await page.user.click(save());
    await screen.findByText('Couldn’t save the project');
    expect(sent).toEqual([]);
    page.setAll('good');
    // The colleague's own, by chance the same as the one that was never sent.
    project = { ...project, name: 'Same words' };
    await page.user.type(field('Name'), ' and more');
    await page.user.click(save());
    expect(await screen.findByRole('dialog')).toHaveTextContent('Same words');
    expect(sent).toEqual([]);
  });

  it('a text that was not sent and is taken back is no change', async () => {
    const page = await open();
    await page.user.type(field('Name'), '!');
    page.setAll('broken');
    await page.user.click(save());
    await screen.findByText('Couldn’t save the project');
    page.setAll('good');
    project = { ...project, name: 'Their name' };
    await page.user.type(field('Name'), '{Backspace}');
    await page.user.type(field('Description'), ' and mine');
    await page.user.click(save());
    await waitFor(() => {
      expect(replace).toHaveBeenCalledOnce();
    });
    expect(sent).toEqual([{ name: 'Their name', description: 'Old description and mine' }]);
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

  it('is not sent when the project cannot be read first', async () => {
    const page = await open();
    await page.user.type(field('Name'), ' of mine');
    page.setAll('broken');
    await page.user.click(save());
    expect(await screen.findByText('Couldn’t save the project')).toBeInTheDocument();
    expect(sent).toEqual([]);
    expect(field('Name')).toHaveValue('Old name of mine');
  });

  it('is not sent when the edit right has gone by then', async () => {
    const page = await open();
    await page.user.type(field('Name'), ' of mine');
    page.setAll('refused');
    await page.user.click(save());
    expect(await screen.findByText('Project not found')).toBeInTheDocument();
    expect(sent).toEqual([]);
  });

  it('is not sent for the next person', async () => {
    const page = await open();
    await page.user.type(field('Name'), ' of mine');
    page.setAll('held');
    await page.user.click(save());
    await waitFor(() => {
      expect(page.api.running.project).toBe(1);
    });
    act(() => {
      sessionStore.setState({ accessToken: undefined });
      sessionStore.setState({ accessToken: 'next' });
    });
    page.setAll('good');
    page.release();
    await wait(100);
    expect(sent).toEqual([]);
    expect(replace).not.toHaveBeenCalled();
  });

  it.each([200, 403])('its late answer (%i) does nothing for the next person', async (status) => {
    const page = await open();
    let answer!: () => void;
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    server.use(
      http.patch(`*${URL}`, async () => {
        sent.push({ name: '', description: '' });
        await held;
        return status === 200
          ? HttpResponse.json({ ...project, name: 'Saved by the first' })
          : HttpResponse.json({ code: 'project.forbidden', message: 'no' }, { status });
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
    expect(page.queryClient.getQueryData(getProjectGetByKeyQueryKey('team', 'WEB'))).toMatchObject({
      name: 'Old name',
    });
    expect(page.api.reads.project).toBe(reads);
  });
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
      server.use(
        http.patch(`*${URL}`, async ({ request }) => {
          const body = (await request.json()) as (typeof sent)[number];
          if (!seen.includes(project.name)) wrong.push(`${project.name} > ${body.name}`);
          seen.push(body.name);
          if (saves !== 'broken') project = { ...project, ...body };
          return saves === 'good'
            ? HttpResponse.json(project)
            : HttpResponse.json(null, { status: 503 });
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
        // The colleague had the same text: saved without a request, and the page would be left here.
        if (
          replace.mock.calls.length > 0 &&
          seen.length > 0 &&
          nameField().value === project.name
        ) {
          seen.push(project.name);
        }
        replace.mockClear();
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
