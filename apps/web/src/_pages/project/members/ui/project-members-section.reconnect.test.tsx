import { act, fireEvent, screen, within } from '@testing-library/react';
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
} from '@/shared/lib/testing';
import { ProjectMembersSection } from './project-members-section';

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }) }));
vi.mock('socket.io-client', () => ({ io: vi.fn() }));

const URL = '/api/workspaces/team/projects/WEB';
const changed = { workspaceSlug: 'team', projectKey: 'WEB' };
const id = (n: number) => `0198e99f-5b4d-7b3f-b58f-0e675c87${String(n).padStart(4, '0')}`;
const person = (n: number, name: string, role = 'MEMBER') => ({
  userId: id(n),
  name,
  avatarUrl: null,
  role,
});

let members: ReturnType<typeof person>[];
let candidates: { userId: string; name: string; avatarUrl: null }[];
let sent: string[];
let removeStyles: () => void;

resetReconnectsAround();

beforeEach(() => {
  removeStyles = addVisibilityStyles();
  startTestSession();
  members = [person(1, 'Ada Admin', 'ADMIN'), person(2, 'Bob Member')];
  candidates = [3, 4].map((n) => ({
    userId: id(n),
    name: n === 3 ? 'Carol New' : 'Dan New',
    avatarUrl: null,
  }));
  sent = [];
  server.use(
    http.get('*/api/auth/me', () =>
      HttpResponse.json({ id: id(1), name: 'Ada Admin', email: 'ada@example.com' }),
    ),
    http.post(`*${URL}/members`, async ({ request }) => {
      const { userId } = (await request.json()) as { userId: string };
      sent.push(`add ${userId}`);
      const added = person(3, 'Carol New');
      members = [...members, added];
      candidates = candidates.filter((one) => one.userId !== userId);
      return HttpResponse.json(added, { status: 201 });
    }),
    http.delete(`*${URL}/members/:userId`, ({ params }) => {
      sent.push(`remove ${String(params.userId)}`);
      members = members.filter(({ userId }) => userId !== params.userId);
      return new HttpResponse(null, { status: 204 });
    }),
  );
});

afterEach(() => {
  removeStyles();
  vi.useRealTimers();
});

const open = () =>
  openReconnectingPage({
    ui: <ProjectMembersSection workspaceSlug="team" projectKey="WEB" />,
    useEvents: useChannelAccessEvents,
    parts: {
      project: {
        url: URL,
        body: () => ({
          id: id(9),
          key: 'WEB',
          name: 'Web',
          description: '',
          canCreateChannel: true,
          canEditProject: true,
          memberRole: 'ADMIN',
          canManageMembers: true,
          canReadTasks: true,
          canLeaveProject: true,
        }),
      },
      members: { url: `${URL}/members`, body: () => members },
      candidates: { url: `${URL}/member-candidates`, body: () => candidates },
    },
    ready: 'Bob Member',
  });
type Page = Awaited<ReturnType<typeof open>>;
// Not the list of the field, which is a dialog too.
const dialogBox = () =>
  screen.getByRole('dialog', { name: /^(Add member|Remove from|Leave this)/ });
const dialog = () => within(dialogBox());
const openAdding = async (page: Page) => {
  await page.user.click(screen.getByRole('button', { name: 'Add' }));
  await page.settled();
  await page.user.click(dialog().getByRole('button', { name: 'Workspace member' }));
  return dialog();
};
const noticeIn = (element: HTMLElement) =>
  within(element).queryAllByTestId('unconfirmed-notice')[0];

describe('the members of a project after a reconnect (UL-1127)', () => {
  it.each([
    ['project', 'broken'],
    ['project', 'unreachable'],
    ['members', 'broken'],
    ['members', 'unreachable'],
  ] as const)(
    'are hidden when the reread of the %s fails (%s), until one succeeds',
    async (part, mode) => {
      const page = await open();
      page.api.modes[part] = mode;
      page.reconnect();
      await page.settled();
      expect(sees('Bob Member')).toBe(false);
      expect(screen.queryByRole('button', { name: 'Add' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Leave project' })).not.toBeInTheDocument();
      expect(isInView(screen.getByRole('link', { name: 'Back to project' }))).toBe(true);
      expect(page.notices()).toHaveLength(1);
      page.hear(PROJECT_CHANGED_EVENT, changed);
      await page.settled();
      expect(sees('Bob Member')).toBe(false);

      const before = { ...page.api.reads };
      await page.bringBack();
      expect(sees('Bob Member')).toBe(true);
      // Only what is not confirmed is asked for.
      expect(page.api.reads).toEqual({ ...before, [part]: before[part] + 1 });
      expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();
    },
    15_000,
  );

  it('are hidden after the limit without an answer', async () => {
    const page = await open();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    page.setAll('held');
    page.reconnect();
    await act(() => vi.advanceTimersByTimeAsync(PAGE_CONFIRM_LIMIT_MS - 1500));
    expect(sees('Bob Member')).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(1600));
    expect(sees('Bob Member')).toBe(false);
    vi.useRealTimers();
    page.setAll('good');
    page.release();
    await page.settled();
    expect(sees('Bob Member')).toBe(true);
  }, 20_000);

  it('a refusal stays one, and a later failure brings nothing back', async () => {
    const page = await open();
    await page.lose();
    page.setAll('refused');
    await page.pressRetry();
    await screen.findByText('No access to project members');
    await page.lose();
    expect(document.body.innerHTML).not.toContain('Bob Member');
  }, 15_000);

  it.each(['Role: Member, Bob Member', 'Actions: Bob Member'])(
    'the open menu “%s” closes, and stays closed',
    async (name) => {
      const page = await open();
      await page.user.click(screen.getByRole('button', { name }));
      expect(screen.getByRole('menu')).toBeInTheDocument();
      await page.lose();
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus();
      await page.bringBack();
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name })).toHaveFocus();
    },
    15_000,
  );

  it('the window of a removal stays, without the name, and waits', async () => {
    const page = await open();
    await page.user.click(screen.getByRole('button', { name: 'Actions: Bob Member' }));
    await page.user.click(screen.getByRole('menuitem', { name: 'Remove' }));
    await page.lose();
    expect(sees('Bob Member')).toBe(false);
    expect(dialog().getByRole('status')).toHaveTextContent('once the page has loaded');
    expect(dialog().getByRole('button', { name: 'Remove' })).toBeDisabled();
    await page.bringBack('reconnect');
    await page.user.click(dialog().getByRole('button', { name: 'Remove' }));
    await page.settled();
    expect(sent).toEqual([`remove ${id(2)}`]);
  }, 15_000);

  it('the window of leaving stays and waits', async () => {
    const page = await open();
    await page.user.click(screen.getByRole('button', { name: 'Leave project' }));
    await page.lose();
    expect(dialog().getByRole('button', { name: 'Leave project' })).toBeDisabled();
    expect(sees('You can save once the page has loaded again')).toBe(true);
    await page.bringBack('reconnect');
    expect(dialog().getByRole('button', { name: 'Leave project' })).toBeEnabled();
  }, 15_000);
});

describe('a window closed over hidden members (UL-1127)', () => {
  it.each([
    ['Add', 'Cancel'],
    ['Add', 'Escape'],
    ['Actions: Bob Member', 'Cancel'],
    ['Actions: Bob Member', 'Escape'],
    ['Leave project', 'Cancel'],
    ['Leave project', 'Escape'],
  ])(
    'leaves the focus on Retry of the page (%s, %s)',
    async (opener, how) => {
      const page = await open();
      await page.user.click(screen.getByRole('button', { name: opener }));
      if (opener.startsWith('Actions')) {
        await page.user.click(screen.getByRole('menuitem', { name: 'Remove' }));
      }
      await page.lose();
      if (how === 'Escape') await page.user.keyboard('{Escape}');
      else await page.user.click(dialog().getByRole('button', { name: how }));
      await page.settled();
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus();
      await page.bringBack();
      expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();
    },
    15_000,
  );
});

describe('the people to add after a reconnect (UL-1127)', () => {
  it.each(['retry in the window', 'a reconnect'])(
    'the list and the chosen person are hidden, nobody is added, and the choice is back (%s)',
    async (how) => {
      const page = await open();
      const window = await openAdding(page);
      await page.user.click(screen.getByRole('option', { name: 'Carol New' }));
      expect(window.getByRole('button', { name: 'Add' })).toBeEnabled();
      await page.lose();
      expect(sees('Carol New')).toBe(false);
      expect(window.getByRole('button', { name: 'Add' })).toBeDisabled();
      const notice = noticeIn(dialogBox())!;
      expect(notice).toHaveTextContent('Couldn’t load candidates');
      const before = { ...page.api.reads };
      page.setAll('good');
      if (how === 'a reconnect') page.reconnect();
      else await page.user.click(within(notice).getByRole('button', { name: 'Retry' }));
      await page.settled();
      for (const part of ['project', 'members', 'candidates'] as const) {
        expect(page.api.reads[part], part).toBe(before[part] + 1);
      }
      expect(page.notices()).toHaveLength(0);
      expect(sees('Carol New')).toBe(true);
      await page.user.click(window.getByRole('button', { name: 'Add' }));
      await page.settled();
      expect(sent).toEqual([`add ${id(3)}`]);
    },
    15_000,
  );

  it('the open list closes', async () => {
    const page = await open();
    await openAdding(page);
    expect(screen.getByRole('option', { name: 'Dan New' })).toBeInTheDocument();
    await page.lose();
    expect(screen.queryByRole('option')).not.toBeInTheDocument();
    expect(dialog().getByRole('button', { name: 'Retry' })).toHaveFocus();
    await page.user.keyboard('{Escape}');
    await page.settled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus();
  }, 15_000);

  it('are hidden also when only they are not confirmed, and the page behind is not', async () => {
    const page = await open();
    await openAdding(page);
    await page.user.click(screen.getByRole('option', { name: 'Carol New' }));
    const chosen = dialog().getByRole('button', { name: 'Workspace member: Carol New' });
    chosen.focus();
    page.api.modes.candidates = 'broken';
    page.reconnect();
    await page.settled();
    // The same field, so its focus can come back.
    expect(chosen).toBeInTheDocument();
    expect(page.notices()).toHaveLength(1);
    expect(noticeIn(dialogBox())).toBeDefined();
    expect(dialog().getByRole('button', { name: 'Add' })).toBeDisabled();
    expect(sees('Bob Member')).toBe(true);
    await page.user.click(dialog().getByRole('button', { name: 'Cancel' }));
    await page.settled();
    expect(page.notices()).toHaveLength(0);
  }, 15_000);

  it('a person who is no longer offered is not chosen after the good read', async () => {
    const page = await open();
    await openAdding(page);
    await page.user.click(screen.getByRole('option', { name: 'Carol New' }));
    await page.lose();
    candidates = candidates.slice(1);
    await page.bringBack('reconnect');
    expect(sees('Carol New')).toBe(false);
    expect(dialog().getByRole('button', { name: 'Add' })).toBeDisabled();
  }, 15_000);
});

describe('the members in any order of reconnects, failures, events and presses', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])(
    'shows only what is confirmed (seed %i)',
    async (seed) => {
      const page = await open();
      const next = seededRandom(seed);
      const pick = <T,>(items: readonly T[]) => items[Math.floor(next() * items.length)]!;
      const parts = ['project', 'members', 'candidates'] as const;
      await openAdding(page);
      await page.user.click(screen.getByRole('option', { name: 'Carol New' }));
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
          const notices = page.notices();
          if (notices.length > 0) {
            const notice = pick(notices);
            fireEvent.click(within(notice).getByRole('button', { name: 'Retry', hidden: true }));
          }
        },
        event: () => {
          page.hear(PROJECT_CHANGED_EVENT, changed);
        },
        rename: () => {
          members = [members[0]!, person(2, `Bob ${String(log.length)}`)];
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
        const { project, members: isListed, candidates: isOffered } = page.api.confirmed;
        expect(sees('Ada Admin'), where).toBe(project && isListed);
        expect(sees('Carol New'), where).toBe(project && isListed && isOffered);
        const add = dialog().getByRole<HTMLButtonElement>('button', { name: 'Add' });
        expect(add.disabled, where).toBe(!(project && isListed && isOffered));
        expect(page.api.running, where).toEqual({ project: 0, members: 0, candidates: 0 });
      }
    },
    30_000,
  );
});
