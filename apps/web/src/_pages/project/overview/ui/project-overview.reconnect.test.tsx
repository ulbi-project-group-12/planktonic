import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROJECT_CHANGED_EVENT } from '@app/contracts';
import { useChannelAccessEvents } from '@/entities/channel';
import { PAGE_CONFIRM_LIMIT_MS } from '@/shared/api';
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
import { ProjectOverview } from './project-overview';

vi.mock('socket.io-client', () => ({ io: vi.fn() }));

const URL = '/api/workspaces/team/projects/WEB';
const changed = { workspaceSlug: 'team', projectKey: 'WEB' };
const LEVEL = 'Notifications from the project’s channels';

let project: Record<string, unknown> & { name: string };
let level: { level: string; source: string };
let members: number;
let sent: string[];
let holdSaves: Promise<void> | undefined;
let removeStyles: () => void;

resetReconnectsAround();

beforeEach(() => {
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
  level = { level: 'MENTIONS', source: 'PROJECT' };
  members = 7;
  sent = [];
  holdSaves = undefined;
  server.use(
    http.get('*/api/workspaces/team', () =>
      HttpResponse.json({ id: 'w', slug: 'team', name: 'Alpha Team' }),
    ),
    http.put(`*${URL}/notification-level`, async ({ request }) => {
      const body = (await request.json()) as { level: string };
      sent.push(body.level);
      await holdSaves;
      level = { level: body.level, source: 'PROJECT' };
      return HttpResponse.json(level);
    }),
  );
});

afterEach(() => {
  removeStyles();
  vi.useRealTimers();
});

const open = () =>
  openReconnectingPage({
    ui: <ProjectOverview workspaceSlug="team" projectKey="WEB" />,
    useEvents: useChannelAccessEvents,
    parts: {
      project: { url: URL, body: () => project },
      members: {
        url: `${URL}/members`,
        body: () =>
          Array.from({ length: members }, (_, n) => ({
            userId: `0198e99f-5b4d-7b3f-b58f-0e675c87${String(n + 10).padStart(4, '0')}`,
            name: `Person ${String(n)}`,
            avatarUrl: null,
            role: 'MEMBER',
          })),
      },
      level: { url: `${URL}/notification-level`, body: () => level },
    },
    ready: 'Old name',
  });
const levelButton = () =>
  [...document.querySelectorAll('button')].find((button) =>
    button.getAttribute('aria-label')?.startsWith(LEVEL),
  )!;

describe('the project page after a reconnect (UL-1127)', () => {
  it('changes nothing while it is read again, once, and after a good answer', async () => {
    const page = await open();
    const before = { ...page.api.reads };
    page.setAll('held');
    page.reconnect();
    await waitFor(() => {
      expect(page.api.running).toEqual({ project: 1, members: 1, level: 1 });
    });
    for (const text of ['Old name', 'Old description', 'Mentions only', '7']) {
      expect(sees(text), text).toBe(true);
    }
    page.setAll('good');
    page.release();
    await page.settled();
    expect(sees('Old name')).toBe(true);
    expect(page.notices()).toHaveLength(0);
    for (const part of ['project', 'members', 'level'] as const) {
      expect(page.api.reads[part]).toBe(before[part] + 1);
    }
  });

  it.each(['broken', 'unreachable'] as const)(
    'hides the old data after a failed reread (%s) until one succeeds',
    async (mode) => {
      const page = await open();
      await page.lose(mode);
      for (const text of ['Old name', 'Old description', 'Mentions only', '7', 'Alpha Team']) {
        expect(sees(text), text).toBe(false);
      }
      expect(screen.queryByRole('link')).not.toBeInTheDocument();
      expect(page.notices()[0]).toHaveTextContent('Couldn’t load the project');
      project = { ...project, name: 'New name' };
      page.hear(PROJECT_CHANGED_EVENT, changed);
      await page.settled();
      expect(sees('New name')).toBe(false);

      const before = { ...page.api.reads };
      await page.bringBack();
      for (const text of ['New name', 'Mentions only', '7']) expect(sees(text), text).toBe(true);
      for (const part of ['project', 'members', 'level'] as const) {
        expect(page.api.reads[part], part).toBe(before[part] + 1);
      }
      // Retry has gone with the notice: the focus stays at that place.
      expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();
    },
    15_000,
  );

  it('a live event whose read succeeds brings it back: that is a full read', async () => {
    const page = await open();
    await page.lose();
    page.setAll('good');
    page.hear(PROJECT_CHANGED_EVENT, changed);
    await page.settled();
    expect(sees('Old name')).toBe(true);
    // The event does not read the level.
    expect(sees('Mentions only')).toBe(false);
  });

  it('hides them after the limit without an answer', async () => {
    const page = await open();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    page.setAll('held');
    page.reconnect();
    await act(() => vi.advanceTimersByTimeAsync(PAGE_CONFIRM_LIMIT_MS - 1500));
    expect(sees('Old name')).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(1600));
    expect(sees('Old name')).toBe(false);
    expect(page.notices()[0]).toHaveTextContent('Loading the project');
    vi.useRealTimers();
    page.setAll('good');
    page.release();
    await page.settled();
    expect(sees('Old name')).toBe(true);
  }, 20_000);

  it('the count and the level go alone when only they have no answer', async () => {
    const page = await open();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    page.api.modes.members = 'held';
    page.api.modes.level = 'held';
    page.reconnect();
    await act(() => vi.advanceTimersByTimeAsync(PAGE_CONFIRM_LIMIT_MS + 100));
    expect(sees('Old name')).toBe(true);
    expect(sees('7')).toBe(false);
    expect(sees('Mentions only')).toBe(false);
    // It is being read: nothing has failed.
    expect(levelButton()).not.toHaveTextContent('Couldn’t load');
    vi.useRealTimers();
    page.setAll('good');
    page.release();
    await page.settled();
    expect(sees('7')).toBe(true);
    expect(sees('Mentions only')).toBe(true);
  }, 20_000);

  it('a refusal stays one, and a later failure brings nothing back', async () => {
    const page = await open();
    await page.lose();
    page.setAll('refused');
    await page.pressRetry();
    await screen.findByRole('heading', { name: 'Project not found' });
    await page.lose();
    expect(document.body.innerHTML).not.toContain('Old ');
  }, 15_000);

  it('the count of members goes alone when only it is not confirmed', async () => {
    const page = await open();
    page.api.modes.members = 'broken';
    page.reconnect();
    await page.settled();
    expect(sees('Old name')).toBe(true);
    expect(sees('7')).toBe(false);
    expect(page.notices()).toHaveLength(0);
  });
});

describe('the notification level after a reconnect (UL-1127)', () => {
  it('is not shown or changed when only it is not confirmed, and has its own Retry', async () => {
    const page = await open();
    page.api.modes.level = 'broken';
    page.reconnect();
    await page.settled();
    expect(sees('Old name')).toBe(true);
    expect(sees('Mentions only')).toBe(false);
    expect(levelButton()).toHaveTextContent('Couldn’t load');
    await page.user.click(levelButton());
    expect(screen.queryByRole('menuitemradio')).not.toBeInTheDocument();
    level = { level: 'NONE', source: 'PROJECT' };
    page.api.modes.level = 'good';
    const before = page.api.reads.level;
    await page.user.click(screen.getByRole('menuitem', { name: 'Retry' }));
    await page.settled();
    expect(page.api.reads.level).toBe(before + 1);
    expect(levelButton()).toHaveTextContent('Nothing');
  }, 15_000);

  it('its menu closes with the page, and when Retry in it gives way to the levels', async () => {
    const page = await open();
    await page.user.click(levelButton());
    expect(screen.getByRole('menu')).toBeInTheDocument();
    // The level itself is confirmed.
    page.api.modes.project = 'broken';
    page.reconnect();
    await page.settled();
    expect(page.api.confirmed).toMatchObject({ project: false, level: true });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus();
    await page.bringBack();
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(levelButton()).toHaveFocus();

    page.api.modes.level = 'broken';
    page.reconnect();
    await page.settled();
    await page.user.click(levelButton());
    expect(screen.getByRole('menuitem', { name: 'Retry' })).toBeInTheDocument();
    page.setAll('good');
    page.reconnect();
    await page.settled();
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(levelButton()).toHaveTextContent('Mentions only');
  }, 15_000);

  it('a change on its way is not read over, and is read after its answer, once', async () => {
    const page = await open();
    let go!: () => void;
    holdSaves = new Promise<void>((resolve) => {
      go = resolve;
    });
    const before = page.api.reads.level;
    page.api.modes.level = 'held';
    page.reconnect();
    await waitFor(() => {
      expect(page.api.reads.level).toBe(before + 1);
    });
    page.api.modes.level = 'good';
    await page.user.click(levelButton());
    await page.user.click(screen.getByRole('menuitemradio', { name: 'Nothing' }));
    await wait(50);
    // A read now would bring the level from before the change.
    expect(page.api.reads.level).toBe(before + 1);
    expect(levelButton()).toHaveTextContent('Nothing');
    go();
    await page.settled();
    expect(page.api.reads.level).toBe(before + 2);
    expect(page.api.confirmed.level).toBe(true);
    expect(levelButton()).toHaveTextContent('Nothing');
    expect(sent).toEqual(['NONE']);
  }, 15_000);

  /** A change of the level whose answer waits for `go`; `fails` says what it is then. */
  const changing = async (fails?: 'refused' | 'lost') => {
    const page = await open();
    let go!: () => void;
    const held = new Promise<void>((resolve) => {
      go = resolve;
    });
    server.use(
      http.put(`*${URL}/notification-level`, async () => {
        await held;
        if (fails === 'refused') return HttpResponse.json(null, { status: 503 });
        level = { level: 'NONE', source: 'PROJECT' };
        return fails ? HttpResponse.error() : HttpResponse.json(level);
      }),
    );
    await page.user.click(levelButton());
    await page.user.click(screen.getByRole('menuitemradio', { name: 'Nothing' }));
    await wait(20);
    return { page, go, before: page.api.reads.level };
  };

  it.each([
    [undefined, 'Nothing'],
    ['refused', 'Mentions only'],
    ['lost', 'Nothing'],
  ] as const)(
    'no reconnect, Retry, focus or time limit reads it while a change is on its way, the end does (%s)',
    async (fails, shown) => {
      const { page, go, before } = await changing(fails);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
      page.api.modes.project = 'broken';
      page.reconnect();
      await act(() => vi.advanceTimersByTimeAsync(PAGE_CONFIRM_LIMIT_MS + 100));
      vi.useRealTimers();
      expect(page.api.reads.level).toBe(before);
      expect(sees('Mentions only')).toBe(false);

      // Retry of the page, without the level.
      page.setAll('good');
      await page.pressRetry();
      await page.settled();
      expect(sees('Old name')).toBe(true);
      expect(page.api.reads.level).toBe(before);

      // Retry of the level.
      expect(levelButton()).not.toHaveTextContent(/./);
      await page.user.click(levelButton());
      await page.user.click(screen.getByRole('menuitem', { name: 'Retry' }));
      act(() => {
        window.dispatchEvent(new Event('visibilitychange'));
      });
      await wait(50);
      expect(page.api.reads.level).toBe(before);

      go();
      await page.settled();
      expect(page.api.reads.level).toBe(before + 1);
      expect(levelButton()).toHaveTextContent(shown);
    },
    20_000,
  );

  it('Retry reads it again while the read after the change hangs', async () => {
    const { page, go, before } = await changing();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    page.api.modes.level = 'held';
    page.reconnect();
    go();
    await waitFor(() => {
      expect(page.api.reads.level).toBe(before + 1);
    });
    await act(() => vi.advanceTimersByTimeAsync(PAGE_CONFIRM_LIMIT_MS + 100));
    vi.useRealTimers();
    expect(sees('Nothing')).toBe(false);
    await page.user.click(levelButton());
    await page.user.click(screen.getByRole('menuitem', { name: 'Retry' }));
    await waitFor(() => {
      expect(page.api.reads.level).toBe(before + 2);
    });
    page.api.modes.level = 'good';
    page.release();
    await page.settled();
    expect(levelButton()).toHaveTextContent('Nothing');
  }, 20_000);

  it('a reconnect asks again for the read after the change, which confirms nothing by then', async () => {
    const { page, go, before } = await changing();
    page.api.modes.level = 'held';
    go();
    await waitFor(() => {
      expect(page.api.reads.level).toBe(before + 1);
    });
    page.reconnect();
    await waitFor(() => {
      expect(page.api.reads.level).toBe(before + 2);
    });
    page.api.modes.level = 'good';
    page.release();
    await page.settled();
    expect(page.api.confirmed.level).toBe(true);
    expect(levelButton()).toHaveTextContent('Nothing');
  }, 15_000);
});

describe('the project page in any order of reconnects, failures, events and presses', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])(
    'shows only what is confirmed (seed %i)',
    async (seed) => {
      const page = await open();
      const next = seededRandom(seed);
      const pick = <T,>(items: readonly T[]) => items[Math.floor(next() * items.length)]!;
      const parts = ['project', 'members', 'level'] as const;
      const log: string[] = [];
      const steps: Record<string, () => void> = {
        break: () => {
          page.api.modes[pick(parts)] = pick(['broken', 'unreachable'] as const);
        },
        mend: () => {
          page.api.modes[pick(parts)] = 'good';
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
      };
      for (let step = 0; step < 25; step += 1) {
        const name = pick(Object.keys(steps));
        log.push(name);
        steps[name]!();
        if (next() < 0.3) continue;
        await page.settled();
        const where = `seed ${String(seed)}: ${log.join(', ')}`;
        const { project: isShown, members: isCounted, level: isLevel } = page.api.confirmed;
        expect(sees('Old description'), where).toBe(isShown);
        // It also goes when a read that no reconnect has asked for fails.
        if (!isShown || !isCounted) expect(sees('7'), where).toBe(false);
        expect(sees('Mentions only'), where).toBe(isShown && isLevel);
        expect(isInView(levelButton()), where).toBe(isShown);
        expect(page.notices(), where).toHaveLength(isShown ? 0 : 1);
        expect(page.api.running, where).toEqual({ project: 0, members: 0, level: 0 });
      }
      await page.bringBack('reconnect');
      for (const text of ['Old description', '7', 'Mentions only']) expect(sees(text)).toBe(true);
    },
    30_000,
  );
});
