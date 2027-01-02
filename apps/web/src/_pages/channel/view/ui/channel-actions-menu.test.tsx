import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { delay, HttpResponse, http } from 'msw';
import { VirtuosoMockContext } from 'react-virtuoso';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getNotificationLevelGetQueryKey } from '@/shared/api';
import { aiOfferedHandler } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { ChannelView } from './channel-view';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

const SLUG = 'chan-menu';
const CHANNEL_ID = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e71';

let puts: unknown[] = [];
let level = 'ALL';

beforeEach(() => {
  puts = [];
  level = 'ALL';
  server.use(
    aiOfferedHandler(),
    http.get('*/api/channels/:channelId/notification-level', () =>
      HttpResponse.json({ level, source: 'CHANNEL' }),
    ),
    http.put('*/api/channels/:channelId/notification-level', async ({ request }) => {
      puts.push(await request.json());
      // The change stays in flight: the tests look at what can be done meanwhile.
      await delay('infinite');
      return HttpResponse.json({ level: 'NONE', source: 'CHANNEL' });
    }),
  );
});

function open(channel: Record<string, unknown> = {}, aiAssistant = false) {
  server.use(
    http.get(`*/api/workspaces/${SLUG}/channels/${CHANNEL_ID}`, () =>
      HttpResponse.json({
        id: CHANNEL_ID,
        name: 'general',
        description: '',
        type: 'PUBLIC',
        projectKey: 'WEB',
        archivedAt: null,
        canManageChannel: true,
        ...channel,
      }),
    ),
  );
  const { queryClient } = renderWithApi(
    <VirtuosoMockContext value={{ viewportHeight: 300, itemHeight: 60 }}>
      <ChannelView workspaceSlug={SLUG} channelId={CHANNEL_ID} aiAssistant={aiAssistant} />
    </VirtuosoMockContext>,
  );
  return Object.assign(userEvent.setup(), { queryClient });
}

const more = () => screen.findByRole('button', { name: 'More channel actions' });

async function openMenu(user: UserEvent) {
  await user.click(await more());
  return screen.getByRole('menu');
}

const names = (menu: HTMLElement) =>
  [...menu.querySelectorAll('[role^=menuitem]')].map((item) => item.textContent);

/** The window's side of `desktop-s`: jsdom does not lay out, so `matchMedia` is told. */
function stubWidth(initiallyWide: boolean) {
  let wide = initiallyWide;
  const listeners = new Set<() => void>();
  vi.stubGlobal('matchMedia', () => ({
    get matches() {
      return wide;
    },
    addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
  }));
  return (next: boolean) => {
    wide = next;
    act(() => {
      for (const listener of listeners) listener();
    });
  };
}

// jsdom has no CSS: what `desktop-s:hidden` takes out of the wide layout is told by the class.
const onWide = (element: Element) => element.closest('.desktop-s\\:hidden') === null;

/** The group of the header's buttons, next to the title. */
async function headerActions() {
  return (await more()).parentElement!;
}

const wideRow = (group: HTMLElement) =>
  [...group.querySelectorAll('button')]
    .filter(onWide)
    .map((button) => button.getAttribute('aria-label') ?? button.textContent);

const PINNED = 'PinnedPinned';
const ROW = [
  'Catch me up',
  'Join voice',
  PINNED,
  'Channel notifications: All',
  'More channel actions',
];

describe('ChannelView header on a wide screen (UL-1081)', () => {
  beforeEach(() => {
    stubWidth(true);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ['the manager of a public channel', {}, ['Members', 'Settings']],
    ['a member of a public channel', { canManageChannel: false }, ['Members']],
    [
      'the manager of a private channel',
      { type: 'PRIVATE' },
      ['Members', 'Settings', 'Leave channel'],
    ],
    [
      'a member of a private channel',
      { type: 'PRIVATE', canManageChannel: false },
      ['Members', 'Leave channel'],
    ],
  ])('shows %s the frequent actions, the rare ones in the menu', async (_c, channel, menu) => {
    const user = open(channel, true);
    const group = await headerActions();
    await screen.findByRole('button', { name: 'Channel notifications: All' });
    await screen.findByRole('button', { name: 'Catch me up' });
    expect(wideRow(group)).toEqual(ROW);
    // The group sits beside the title, which gives way; jsdom has no layout, so classes tell.
    expect(screen.getByRole('heading', { level: 1 }).parentElement?.nextElementSibling).toBe(group);
    expect(screen.getByRole('heading', { level: 1 })).toHaveClass(
      'desktop-s:flex-1',
      'desktop-s:min-w-32',
      'desktop-s:line-clamp-2',
    );

    // Nothing hidden by CSS only: what the header has a button for is not in the menu at all.
    const opened = await openMenu(user);
    expect(names(opened)).toEqual(menu);
    // One line, before Leave; the one of the notification level is gone with it.
    expect(within(opened).queryAllByRole('separator')).toHaveLength(
      menu.includes('Leave channel') ? 1 : 0,
    );
  });

  it.each([
    ['m', 'Settings', 'Members'],
    ['c', 'Members', 'Members'],
    ['n', 'Members', 'Members'],
    ['{End}', 'Members', 'Leave channel'],
    ['{Home}', 'Leave channel', 'Members'],
    ['{ArrowDown}', 'Leave channel', 'Leave channel'],
  ])('keeps %s from %s among the items shown', async (key, from, to) => {
    const user = open({ type: 'PRIVATE' }, true);
    await screen.findByRole('button', { name: 'Channel notifications: All' });
    await openMenu(user);
    const item = (name: string) => screen.getByRole('menuitem', { name });
    act(() => {
      item(from).focus();
    });
    await user.keyboard(key);
    await waitFor(() => {
      expect(item(to)).toHaveFocus();
    });
  });

  it('keeps Leave group in the row of a group, with no menu button', async () => {
    open({ type: 'GROUP', name: '', canManageChannel: false });
    expect(wideRow(await headerActions())).toEqual([PINNED, 'Leave group']);
  });
});

describe('ChannelActionsMenu (UL-853)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('follows the window across the breakpoint while it is open', async () => {
    const setWide = stubWidth(false);
    const user = open({}, true);
    const menu = await openMenu(user);
    const narrow = [
      expect.stringMatching(/^Catch me up/),
      'Members',
      'Settings',
      'As in the project',
      'All',
      'Mentions only',
      'Nothing',
    ];
    await waitFor(() => {
      expect(names(menu)).toEqual(narrow);
    });

    setWide(true);
    expect(names(menu)).toEqual(['Members', 'Settings']);
    expect(menu).toContainElement(document.activeElement as HTMLElement);

    setWide(false);
    expect(names(menu)).toEqual(narrow);
  });

  it.each([
    [
      'a public channel its manager',
      {},
      ['Members', 'Settings', 'As in the project', 'All', 'Mentions only', 'Nothing'],
    ],
    [
      'a private channel',
      { type: 'PRIVATE' },
      [
        'Members',
        'Settings',
        'Leave channel',
        'As in the project',
        'All',
        'Mentions only',
        'Nothing',
      ],
    ],
    [
      'an archived channel',
      { type: 'PRIVATE', archivedAt: '2026-12-01T00:00:00.000Z' },
      ['Members', 'Leave channel', 'As in the project', 'All', 'Mentions only', 'Nothing'],
    ],
    ['a group', { type: 'GROUP', name: '', canManageChannel: false }, ['Leave group']],
  ])('offers %s its actions', async (_case, channel, expected) => {
    const user = open(channel);
    const menu = await openMenu(user);
    await waitFor(() => {
      expect(names(menu)).toEqual(expected);
    });
  });

  it('has no button in a direct message', async () => {
    open({
      type: 'DM',
      name: '',
      canManageChannel: false,
      directMessagePeer: { userId: CHANNEL_ID, name: 'Maria', active: true },
    });
    expect(await screen.findByRole('heading', { name: 'Maria' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'More channel actions' })).not.toBeInTheDocument();
  });

  it('leaves the level out when it is not the user’s to see', async () => {
    server.use(
      http.get('*/api/channels/:channelId/notification-level', () =>
        HttpResponse.json({ statusCode: 403, code: 'common.forbidden' }, { status: 403 }),
      ),
    );
    const user = open();
    const menu = await openMenu(user);
    await waitFor(() => {
      expect(names(menu)).toEqual(['Members', 'Settings']);
    });
  });

  it('keeps the place of the choices while the level loads, below the other actions', async () => {
    let answer: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    server.use(
      http.get('*/api/channels/:channelId/notification-level', async () => {
        await answered;
        return HttpResponse.json({ level: 'ALL', source: 'CHANNEL' });
      }),
    );
    const user = open();
    const menu = await openMenu(user);
    const items = () => [...menu.querySelectorAll('[role^=menuitem]')];
    const loading = items();
    expect(loading.map((item) => item.textContent)).toEqual([
      'Members',
      'Settings',
      'As in the project',
      'All',
      'Mentions only',
      'Nothing',
    ]);
    for (const item of loading.slice(2)) expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(within(menu).queryByRole('menuitem', { name: 'Retry' })).not.toBeInTheDocument();

    answer();
    await waitFor(() => {
      expect(within(menu).getByRole('menuitemradio', { name: 'All' })).toBeChecked();
    });
    expect(items()).toEqual(loading);
  });

  it('closes when the layout hides its button, and focuses the title', async () => {
    const user = open();
    const trigger = await more();
    await user.click(trigger);
    // What `desktop-s:hidden` does once the window is wide; jsdom has no CSS.
    trigger.style.display = 'none';
    fireEvent(window, new Event('resize'));

    await waitFor(() => {
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'general' })).toHaveFocus();
    });
  });

  it('works from the keyboard and gives the focus back on Escape', async () => {
    const user = open();
    const trigger = await more();
    trigger.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(screen.getByRole('menuitemradio', { name: 'All' })).toBeInTheDocument();
    });
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('menu')).toContainElement(document.activeElement as HTMLElement);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(trigger).toHaveFocus();
    });
  });

  it.each([
    ['Members', 'Channel members'],
    ['Settings', 'Channel settings'],
    ['Leave channel', 'Are you sure you want to leave this channel?'],
  ])('opens %s and returns the focus to the menu button', async (item, title) => {
    const user = open({ type: 'PRIVATE' });
    const trigger = await more();
    await user.click(trigger);
    await user.click(screen.getByRole('menuitem', { name: item }));

    expect(await screen.findByRole('dialog', { name: title })).toBeInTheDocument();
    await user.keyboard('{Escape}');

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(trigger).toHaveFocus();
    });
  });

  it('sends one change of the level, and no second one while it is in flight', async () => {
    const user = open();
    let menu = await openMenu(user);
    await user.click(await within(menu).findByRole('menuitemradio', { name: 'Nothing' }));
    await waitFor(() => {
      expect(puts).toEqual([{ level: 'NONE' }]);
    });

    menu = await openMenu(user);
    const mentions = within(menu).getByRole('menuitemradio', { name: 'Mentions only' });
    expect(mentions).toHaveAttribute('aria-disabled', 'true');
    expect(puts).toHaveLength(1);
  });

  it('offers Retry when the level could not be loaded', async () => {
    let failing = true;
    server.use(
      http.get('*/api/channels/:channelId/notification-level', () =>
        failing
          ? HttpResponse.json({ statusCode: 500, code: 'common.internal' }, { status: 500 })
          : HttpResponse.json({ level: 'ALL', source: 'CHANNEL' }),
      ),
    );
    const user = open();
    const menu = await openMenu(user);
    const retry = await within(menu).findByRole('menuitem', { name: 'Retry' }, { timeout: 5_000 });
    failing = false;
    await user.click(retry);

    await openMenu(user);
    expect(await screen.findByRole('menuitemradio', { name: 'All' })).toBeChecked();
  });

  it.each([
    ['NONE', 1],
    ['MENTIONS', 0],
  ])('marks a muted channel next to its title (%s)', async (stored, marks) => {
    level = stored;
    open();
    const bell = stored === 'NONE' ? 'Nothing' : 'Mentions only';
    await screen.findByRole('button', { name: `Channel notifications: ${bell}` });
    expect(screen.queryAllByRole('img', { name: 'Channel notifications: Nothing' })).toHaveLength(
      marks,
    );
  });

  it.each([403, 404])(
    'takes the mark away when the level is refused later (%i)',
    async (status) => {
      level = 'NONE';
      const { queryClient } = open();
      const mark = { name: 'Channel notifications: Nothing' };
      expect(await screen.findByRole('img', mark)).toBeInTheDocument();

      server.use(
        http.get('*/api/channels/:channelId/notification-level', () =>
          HttpResponse.json({ statusCode: status, code: 'common.forbidden' }, { status }),
        ),
      );
      await queryClient.refetchQueries({ queryKey: getNotificationLevelGetQueryKey(CHANNEL_ID) });

      await waitFor(() => {
        expect(screen.queryByRole('img', mark)).not.toBeInTheDocument();
      });
    },
  );

  it('keeps two lines of the title as high as the buttons beside it', async () => {
    // jsdom has no layout; low-phone-screen.spec.ts measures it. 2 × 22 px = the 44 px buttons.
    open();
    expect(await screen.findByRole('heading', { name: 'general' })).toHaveClass(
      'max-desktop-s:line-clamp-2',
      'max-desktop-s:leading-5.5',
    );
    expect(await more()).toHaveClass('max-desktop-s:size-11');
  });
});
