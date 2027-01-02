import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROJECT_CHANGED_EVENT,
  STANDUP_EXPECTED_VALUES_MAX,
  type StandupConfig,
  type UpdateStandupConfigRequest,
  UpdateStandupConfigRequestSchema,
} from '@app/contracts';
import { useChannelAccessEvents } from '@/entities/channel';
import { getStandupGetSettingsQueryKey, PAGE_CONFIRM_LIMIT_MS, sessionStore } from '@/shared/api';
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
import { StandupSettings } from './standup-settings';

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));
vi.mock('socket.io-client', () => ({ io: vi.fn() }));

const URL = '/api/workspaces/team/projects/WEB/standup';
const changed = { workspaceSlug: 'team', projectKey: 'WEB' };
const daily = '019a8f00-0000-7000-8000-000000000101';
const random = '019a8f00-0000-7000-8000-000000000102';
const channels = [
  { id: daily, name: 'daily', archivedAt: null },
  { id: random, name: 'random', archivedAt: null },
];
const idOf = (n: number) => `019a8f00-0000-7000-8000-${String(n).padStart(12, '0')}`;

type Config = Omit<StandupConfig, 'channelId'> & { channelId: string | null };
type Part = 'enabled' | 'channelId' | 'schedule' | 'questions';
const PARTS: readonly Part[] = ['enabled', 'channelId', 'schedule', 'questions'];

let config: Config | null;
let canManage: boolean;
/** What the page has heard last of the right: from a refused save, or from a read after it. */
let mayEdit: boolean;
/** The saves that have reached the api, and the values that they have replaced. */
let sent: UpdateStandupConfigRequest[];
let replaced: string[];
/** What becomes of a save: stored and answered, stored without an answer, or not even looked at. */
let saves: 'good' | 'lost' | 'broken';
/** While set, a save waits for it on its way to the api. */
let onTheWay: Promise<void> | undefined;
let changes: number;
let removeStyles: () => void;

const partsOf = ({ enabled, channelId, localTime, days, tz, questions }: Partial<Config>) => ({
  enabled,
  channelId,
  schedule: days && { localTime, days, tz },
  questions: questions?.map(({ text }) => text),
});
const settings = () => ({ config, channels, canManage });
const write = (patch: Partial<Config>) => {
  changes += 1;
  const updatedAt = new Date(Date.UTC(2026, 11, 10, 0, 0, changes)).toISOString();
  config = { ...config!, ...patch, updatedAt };
};

/** The rule of the api: what is stored must be expected, or already the new value. */
function receive(body: UpdateStandupConfigRequest) {
  sent.push(body);
  if (!canManage) {
    mayEdit = false;
    return HttpResponse.json(
      { statusCode: 403, code: 'standup.manage_forbidden', message: 'no', error: 'Forbidden' },
      { status: 403 },
    );
  }
  const { expected, questions, ...fields } = UpdateStandupConfigRequestSchema.parse(body);
  const given = {
    ...(fields as Partial<Config>),
    ...(questions && { questions: questions.map((one, n) => ({ ...one, id: one.id ?? idOf(n) })) }),
  };
  const now = partsOf(config ?? {});
  const next = partsOf(given);
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const differ = PARTS.filter((part) => next[part] !== undefined && !same(next[part], now[part]));
  const isConflict =
    config !== null &&
    differ.some((part) => expected?.[part]?.some((one) => same(one, now[part])) === false);
  if (saves !== 'broken' && !isConflict) {
    if (config) replaced.push(...differ.map((part) => JSON.stringify(now[part])));
    write(given);
  }
  if (saves !== 'good') return HttpResponse.json(null, { status: 503 });
  return isConflict
    ? HttpResponse.json(
        {
          statusCode: 409,
          code: 'standup.version_conflict',
          message: 'Changed',
          error: 'Conflict',
          settings: settings(),
        },
        { status: 409 },
      )
    : HttpResponse.json(settings());
}

function holdSaves() {
  let release!: () => void;
  onTheWay = new Promise<void>((resolve) => {
    release = resolve;
  });
  return release;
}

resetReconnectsAround();

beforeEach(() => {
  removeStyles = addVisibilityStyles();
  startTestSession();
  changes = 0;
  canManage = true;
  mayEdit = true;
  config = {
    channelId: daily,
    questions: [
      { id: idOf(201), text: 'Old first?' },
      { id: idOf(202), text: 'Old second?' },
    ],
    localTime: '09:30',
    days: [1, 3, 5],
    tz: 'Europe/Berlin',
    enabled: true,
    updatedAt: '2026-12-10T00:00:00.000Z',
  };
  sent = [];
  replaced = [];
  saves = 'good';
  onTheWay = undefined;
  server.use(
    http.put(`*${URL}`, async ({ request }) => {
      const body = (await request.json()) as UpdateStandupConfigRequest;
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
    ui: <StandupSettings workspaceSlug="team" projectKey="WEB" />,
    useEvents: useChannelAccessEvents,
    parts: {
      settings: {
        url: URL,
        body: () => {
          mayEdit = canManage;
          return settings();
        },
      },
    },
    ready: 'Standup',
  });
type Page = Awaited<ReturnType<typeof open>>;

// Queries that find what is hidden too: whether it is in view is asked apart.
const question = (n: number) =>
  screen.getByLabelText<HTMLInputElement>(`Question ${String(n)}`, { selector: 'input' });
const time = () => screen.getByLabelText<HTMLInputElement>('Time', { selector: 'input' });
const day = (name: string) => screen.getByLabelText(name, { selector: 'button' });
const toggle = () => screen.getByLabelText('Standup is on', { selector: 'button' });
const channel = () => screen.getByLabelText('Channel', { selector: 'button' });
const save = () => screen.getByText('Save').closest('button')!;
const saved = (page: Page) =>
  waitFor(() => {
    expect(page.queryClient.isMutating()).toBe(0);
  });
const press = async (page: Page) => {
  const before = sent.length;
  fireEvent.click(save());
  await waitFor(() => {
    expect(sent.length).toBe(before + 1);
  });
  await saved(page);
  await page.settled();
};
const set = (input: HTMLInputElement, value: string) => {
  fireEvent.change(input, { target: { value } });
};
const window = () => screen.queryByRole('dialog');
const berlin = { localTime: '09:30', days: [1, 3, 5], tz: 'Europe/Berlin' };

describe('the standup settings after a reconnect (UL-1126)', () => {
  it.each(['broken', 'unreachable'] as const)(
    'hides the old values after a failed reread (%s) until one succeeds',
    async (mode) => {
      const page = await open();
      await page.lose(mode);
      const hidden = [question(1), question(2), time(), day('Mon'), toggle(), channel()];
      for (const field of hidden) expect(isInView(field)).toBe(false);
      expect(page.notices()).toHaveLength(1);
      expect(page.notices()[0]).toHaveTextContent('Couldn’t load the standup settings');
      expect(save()).toBeDisabled();
      expect(sees('You can save once the page has loaded again')).toBe(true);
      const before = page.api.reads.settings;
      await wait(200);
      expect(page.api.reads.settings).toBe(before);
      // A live event asks again, and says nothing by itself.
      page.hear(PROJECT_CHANGED_EVENT, changed);
      await page.settled();
      expect(isInView(question(1))).toBe(false);

      const asked = page.api.reads.settings;
      await page.bringBack();
      expect(page.api.reads.settings).toBe(asked + 1);
      for (const field of hidden) expect(isInView(field)).toBe(true);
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
    expect(isInView(question(1))).toBe(true);
    expect(save()).toBeEnabled();
    await act(() => vi.advanceTimersByTimeAsync(1600));
    expect(isInView(question(1))).toBe(false);
    vi.useRealTimers();
    page.setAll('good');
    page.release();
    await page.settled();
    expect(isInView(question(1))).toBe(true);
  }, 20_000);

  it('what the person has changed stays with its focus, and waits', async () => {
    const page = await open();
    await page.user.click(day('Sun'));
    await page.user.click(toggle());
    await page.user.click(channel());
    await page.user.click(screen.getByRole('option', { name: '# random' }));
    await page.user.click(screen.getByRole('button', { name: 'Add question' }));
    await page.user.type(question(3), 'My own?');
    question(3).setSelectionRange(1, 3);
    const typed = question(3);

    await page.lose();
    for (const own of [typed, day('Sun'), toggle()]) expect(isInView(own)).toBe(true);
    // The rest of the same parts is the stored one, and the channel may be closed by now.
    for (const old of [question(1), time(), channel()]) expect(isInView(old)).toBe(false);
    expect(typed).toHaveFocus();
    expect([typed.value, typed.selectionStart, typed.selectionEnd]).toEqual(['My own?', 1, 3]);
    await page.user.type(typed, '!');
    fireEvent.submit(typed.closest('form')!);
    await wait(50);
    expect(sent).toEqual([]);

    write({ localTime: '12:00' });
    await page.bringBack('reconnect');
    expect(question(3)).toBe(typed);
    expect(typed.value).toContain('!');
    expect(isInView(channel())).toBe(true);
    expect(channel()).toHaveTextContent('# random');
    // Their time and the own days are one part: the own one stays until it is asked about.
    expect(time()).toHaveValue('09:30');
    await press(page);
    expect(window()).toHaveTextContent('Mon, Wed, Fri · 12:00 · Europe/Berlin');
    expect(window()).toHaveTextContent('Mon, Wed, Fri, Sun · 09:30 · Europe/Berlin');
    expect(replaced).toEqual([]);
  }, 20_000);

  it('a refusal stays one, and a later failure brings nothing back', async () => {
    const page = await open();
    set(question(1), 'Mine?');
    await page.lose();
    page.setAll('refused');
    await page.pressRetry();
    await screen.findByText('Project not found');
    await page.lose();
    expect(document.body.innerHTML).not.toContain('Old second?');
    await page.bringBack('reconnect');
    expect(question(2)).toHaveValue('Old second?');
  }, 15_000);
});

describe('a save of the standup settings next to a colleague’s (UL-1042)', () => {
  it('sends only the parts that the person has changed, and keeps the colleague’s', async () => {
    const page = await open();
    set(time(), '10:00');
    write({ enabled: false, questions: [{ id: idOf(201), text: 'Theirs?' }] });
    await press(page);
    expect(sent).toEqual([{ ...berlin, localTime: '10:00', expected: { schedule: [berlin] } }]);
    expect(config).toMatchObject({ enabled: false, localTime: '10:00' });
    expect(question(1)).toHaveValue('Theirs?');
    expect(toggle()).not.toBeChecked();
    expect(screen.getByText('Standup settings saved')).toBeInTheDocument();
    // The next change starts from what is stored now.
    set(time(), '11:00');
    expect(screen.queryByText('Standup settings saved')).not.toBeInTheDocument();
    await press(page);
    expect(sent.at(-1)?.expected).toEqual({ schedule: [{ ...berlin, localTime: '10:00' }] });
  });

  it('a part that nobody changes here follows a live read, a changed one does not', async () => {
    const page = await open();
    set(question(2), 'Mine?');
    write({ localTime: '12:00', questions: [{ id: idOf(203), text: 'Theirs?' }] });
    page.hear(PROJECT_CHANGED_EVENT, changed);
    await page.settled();
    expect(time()).toHaveValue('12:00');
    expect([question(1).value, question(2).value]).toEqual(['Old first?', 'Mine?']);
  });

  it('what is changed and taken back is no change', async () => {
    const page = await open();
    set(question(1), 'Old first?!');
    set(question(1), 'Old first?');
    write({ questions: [{ id: idOf(201), text: 'Theirs?' }] });
    page.hear(PROJECT_CHANGED_EVENT, changed);
    await page.settled();
    expect(question(1)).toHaveValue('Theirs?');
    await press(page);
    // It still says who saved last.
    expect(sent).toEqual([{}]);
  });

  const conflict = async () => {
    const page = await open();
    set(question(1), 'Mine?');
    write({ enabled: false, questions: [{ id: idOf(201), text: 'Theirs?' }] });
    await press(page);
    expect(replaced).toEqual([]);
    sent = [];
    const shown = window()!;
    expect(shown).toHaveTextContent('Now1. Theirs?Yours1. Mine? 2. Old second?');
    // Only what both have changed.
    expect(within(shown).getAllByRole('region')).toHaveLength(1);
    const answer = (name: 'Save mine' | 'Keep theirs') =>
      page.user.click(within(window()!).getByRole('button', { name }));
    return { page, answer };
  };

  it('asks before it replaces what both have changed, and then saves', async () => {
    const { page, answer } = await conflict();
    await answer('Save mine');
    await saved(page);
    await page.settled();
    expect(sent).toMatchObject([
      { expected: { questions: [['Old first?', 'Old second?'], ['Theirs?']] } },
    ]);
    expect(config).toMatchObject({
      enabled: false,
      questions: [{ text: 'Mine?' }, { text: 'Old second?' }],
    });
    expect(screen.getByText('Standup settings saved')).toBeInTheDocument();
  });

  it.each([
    ['', false],
    [', which the page has read', true],
  ])('asks again when the colleague has changed it once more meanwhile%s', async (_, isRead) => {
    const { page, answer } = await conflict();
    write({ questions: [{ id: idOf(201), text: 'Theirs again?' }] });
    // Also when this page has read it: the window still shows, and asks about, what it opened with.
    if (isRead) page.hear(PROJECT_CHANGED_EVENT, changed);
    await page.settled();
    expect(window()).not.toHaveTextContent('Theirs again?');
    await answer('Save mine');
    await saved(page);
    await waitFor(() => {
      expect(window()).toHaveTextContent('Theirs again?');
    });
    expect(replaced).toEqual([]);
  });

  it('keeps theirs when asked to, and drops the own ones', async () => {
    const { answer } = await conflict();
    await answer('Keep theirs');
    await waitFor(() => {
      expect(window()).toBeNull();
    });
    expect(question(1)).toHaveValue('Theirs?');
    expect(toggle()).not.toBeChecked();
    expect(sent).toEqual([]);
    expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();
  });

  it('goes back to the changes, which are still a conflict, when the window is closed', async () => {
    const { page } = await conflict();
    await page.user.keyboard('{Escape}');
    await waitFor(() => {
      expect(window()).toBeNull();
    });
    expect(question(1)).toHaveValue('Mine?');
    await press(page);
    expect(window()).toHaveTextContent('Theirs?');
    expect(replaced).toEqual([]);
  });

  it('the window hides theirs and waits when the page is not confirmed', async () => {
    const { page } = await conflict();
    await page.lose();
    const shown = within(window()!);
    expect(isInView(shown.getByText('1. Theirs?'))).toBe(false);
    expect(isInView(shown.getByText(/1. Mine/))).toBe(true);
    expect(shown.getByRole('button', { name: 'Save mine' })).toBeDisabled();
    expect(shown.getByRole('button', { name: 'Keep theirs' })).toBeDisabled();
    await page.user.keyboard('{Escape}');
    await waitFor(() => {
      expect(window()).toBeNull();
    });
    expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus();
    await page.bringBack();
    expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();
  }, 15_000);

  it('the window keeps in view only what the person has changed when a reread fails', async () => {
    const page = await open();
    set(question(1), 'Mine?');
    set(time(), '10:00');
    await page.user.click(channel());
    await page.user.click(screen.getByRole('option', { name: '# random' }));
    await page.user.click(toggle());
    config = { ...config!, channelId: null };
    channels.push({ id: idOf(103), name: 'theirs', archivedAt: null });
    write({
      channelId: idOf(103),
      tz: 'UTC',
      questions: [
        { id: idOf(201), text: 'Theirs?' },
        { id: idOf(202), text: 'Old second?' },
      ],
    });
    await press(page);
    channels.pop();
    const shown = window()!;
    const text = shown.textContent;
    const pieces = () =>
      [...shown.querySelectorAll('section span')].filter(isInView).map((one) => one.textContent);
    expect(pieces()).toHaveLength(12);

    await page.lose();
    expect(pieces()).toEqual([' · 10:00', '1. Mine?']);
    // The rest keeps its place.
    expect(shown.textContent.replace('You can save once the page has loaded again', '')).toBe(
      text.replace('You can save once the page has loaded again', ''),
    );
    await page.bringBack('reconnect');
    expect(pieces()).toHaveLength(12);
  }, 20_000);

  it('asks about a change that the colleague saves while the own save is on its way', async () => {
    const page = await open();
    const arrive = holdSaves();
    set(time(), '10:00');
    fireEvent.click(save());
    await waitFor(() => {
      expect(page.queryClient.isMutating()).toBe(1);
    });
    // Nothing can be changed meanwhile, and nothing of it is lost.
    expect(time()).toBeDisabled();
    write({ tz: 'UTC' });
    arrive();
    expect(await screen.findByRole('dialog')).toHaveTextContent('Mon, Wed, Fri · 09:30 · UTC');
    expect(config?.tz).toBe('UTC');
    expect(time()).toHaveValue('10:00');
  });

  it('a save whose answer was lost can be sent again or changed further', async () => {
    const page = await open();
    saves = 'lost';
    set(time(), '10:00');
    await press(page);
    expect(screen.getByText('Couldn’t save the standup settings')).toBeInTheDocument();
    saves = 'good';
    await press(page);
    expect(replaced).toHaveLength(1);
    saves = 'lost';
    set(time(), '11:00');
    await press(page);
    saves = 'good';
    set(time(), '10:00');
    await press(page);
    expect(window()).toBeNull();
    expect(config?.localTime).toBe('10:00');
  });

  it.each([429, 400])('what was refused with %i does not count as sent', async (status) => {
    const page = await open();
    set(time(), '10:00');
    server.use(http.put(`*${URL}`, () => HttpResponse.json(null, { status }), { once: true }));
    fireEvent.click(save());
    await screen.findByText('Couldn’t save the standup settings');
    // The colleague's own, by chance the same as the one that was never stored.
    write({ localTime: '10:00' });
    set(time(), '11:00');
    await press(page);
    expect(window()).toHaveTextContent('Mon, Wed, Fri · 10:00 · Europe/Berlin');
    expect(replaced).toEqual([]);
  });

  it('after many lost answers names as many values as the api takes', async () => {
    const page = await open();
    saves = 'broken';
    for (let n = 0; n < STANDUP_EXPECTED_VALUES_MAX + 2; n += 1) {
      set(time(), `10:${String(n + 10)}`);
      await press(page);
    }
    const expected = sent.at(-1)?.expected?.schedule;
    expect(expected).toHaveLength(STANDUP_EXPECTED_VALUES_MAX);
    expect(expected?.[0]).toEqual(berlin);
    expect(expected?.at(-1)).toEqual({ ...berlin, localTime: '10:20' });
  });

  it('asks the second of two admins who set the standup up at the same time', async () => {
    const theirs = config!;
    config = null;
    const page = await open();
    await page.user.click(channel());
    await page.user.click(screen.getByRole('option', { name: '# random' }));
    config = { ...theirs, enabled: true };
    await press(page);
    expect(sent[0]?.expected).toEqual({ enabled: [], channelId: [], schedule: [], questions: [] });
    const shown = window()!;
    // The switch is the same, and the rest is asked about, also what was only offered.
    expect(within(shown).getAllByRole('region')).toHaveLength(3);
    expect(shown).toHaveTextContent('ChannelNow# dailyYours# random');
    expect(replaced).toEqual([]);
    await page.user.click(within(shown).getByRole('button', { name: 'Keep theirs' }));
    await waitFor(() => {
      expect(window()).toBeNull();
    });
    expect(channel()).toHaveTextContent('# daily');
    expect(question(1)).toHaveValue('Old first?');
  });

  it('asks nothing about a channel that is hidden from the person', async () => {
    config = { ...config!, channelId: null };
    const page = await open();
    await page.user.click(channel());
    await page.user.click(screen.getByRole('option', { name: '# random' }));
    fireEvent.click(save());
    await waitFor(() => {
      expect(sent).toEqual([{ channelId: random, expected: { channelId: [] } }]);
    });
  });

  it('goes to the first field that keeps a save from being sent, at each press', async () => {
    await open();
    set(question(2), ' ');
    for (let press = 0; press < 2; press += 1) {
      fireEvent.click(save());
      expect(question(2)).toHaveFocus();
      act(() => {
        question(2).blur();
      });
    }
    expect(sent).toEqual([]);
  });

  it('a conflict whose answer cannot be read is a failed save', async () => {
    const page = await open();
    server.use(http.put(`*${URL}`, () => HttpResponse.text('', { status: 409 }), { once: true }));
    set(time(), '10:00');
    fireEvent.click(save());
    expect(await screen.findByText('Couldn’t save the standup settings')).toBeInTheDocument();
    await page.settled();
    expect(window()).toBeNull();
    expect(time()).toHaveValue('10:00');
  });

  it('the place of the buttons stays when the right goes while the page is open', async () => {
    const page = await open();
    set(question(1), 'Mine?');
    canManage = false;
    page.hear(PROJECT_CHANGED_EVENT, changed);
    await page.settled();
    expect(save()).toBeInTheDocument();
    expect(isInView(save())).toBe(false);
    expect(question(1)).toBeDisabled();
    expect(question(1)).toHaveValue('Mine?');
    expect(
      screen.getAllByText('Only project and workspace admins can change the standup settings.'),
    ).toHaveLength(1);
  });

  describe('a save that is refused because the right has gone', () => {
    const forbidden = 'Only project and workspace admins can change the standup settings.';
    const refused = async () => {
      const page = await open();
      set(question(1), 'Mine?');
      canManage = false;
      await press(page);
      expect(question(1)).toBeDisabled();
      return page;
    };
    const event = async (page: Page) => {
      page.hear(PROJECT_CHANGED_EVENT, changed);
      await page.settled();
    };

    it('locks the form until a later read gives the right back, and loses nothing typed', async () => {
      const page = await refused();
      await event(page);
      expect(question(1)).toBeDisabled();
      canManage = true;
      await event(page);
      expect(question(1)).toBeEnabled();
      expect(question(1)).toHaveValue('Mine?');
      expect(isInView(save())).toBe(true);
      expect(screen.queryByText(forbidden)).not.toBeInTheDocument();
      // Nothing has been saved yet.
      expect(screen.getByText('Couldn’t save the standup settings')).toBeInTheDocument();
      await press(page);
      expect(config?.questions[0]?.text).toBe('Mine?');
      expect(screen.getByText('Standup settings saved')).toBeInTheDocument();
    });

    it('unlocks at once when the reread after the refusal gives the right back', async () => {
      const page = await open();
      set(question(1), 'Mine?');
      server.use(
        http.put(
          `*${URL}`,
          () => HttpResponse.json({ code: 'standup.manage_forbidden' }, { status: 403 }),
          { once: true },
        ),
      );
      fireEvent.click(save());
      expect(await screen.findByText('Couldn’t save the standup settings')).toBeInTheDocument();
      await page.settled();
      expect(question(1)).toBeEnabled();
      expect(question(1)).toHaveValue('Mine?');
    });

    it('does not take the right from the cache when the reread fails', async () => {
      const page = await open();
      set(question(1), 'Mine?');
      canManage = false;
      page.setAll('broken');
      await press(page);
      await event(page);
      expect(page.queryClient.getQueryData(getStandupGetSettingsQueryKey('team', 'WEB'))).toEqual(
        expect.objectContaining({ canManage: true }),
      );
      expect(question(1)).toBeDisabled();
      // The same settings as the cached ones, but read after the refusal.
      canManage = true;
      page.setAll('good');
      await event(page);
      expect(question(1)).toBeEnabled();
      expect(question(1)).toHaveValue('Mine?');
    });

    it('does not take it from a read that was asked before the refusal', async () => {
      const page = await open();
      set(question(1), 'Mine?');
      page.setAll('held');
      page.hear(PROJECT_CHANGED_EVENT, changed);
      await waitFor(() => {
        expect(page.api.running.settings).toBe(1);
      });
      const before = page.api.reads.settings;
      canManage = false;
      fireEvent.click(save());
      // The reread after the refusal.
      await waitFor(() => {
        expect(page.api.reads.settings).toBe(before + 1);
      });
      // Both are answered now; only the later one may be listened to, and it fails.
      canManage = true;
      const queryKey = getStandupGetSettingsQueryKey('team', 'WEB');
      const count = () => page.queryClient.getQueryState(queryKey)?.dataUpdateCount;
      const reads = count();
      page.setAll('broken');
      page.release();
      await saved(page);
      await page.settled();
      expect(count()).toBe(reads);
      expect(question(1)).toBeDisabled();
    });
  });

  it.each([200, 403, 409])(
    'its late answer (%i) does nothing for the next person',
    async (status) => {
      const page = await open();
      let answer!: () => void;
      const held = new Promise<void>((resolve) => {
        answer = resolve;
      });
      const told = { ...settings(), config: { ...config!, localTime: '23:59' } };
      server.use(
        http.put(`*${URL}`, async () => {
          sent.push({});
          await held;
          return HttpResponse.json(
            status === 200
              ? told
              : status === 403
                ? { code: 'standup.manage_forbidden', message: 'no' }
                : {
                    statusCode: 409,
                    code: 'standup.version_conflict',
                    message: 'Changed',
                    error: 'Conflict',
                    settings: told,
                  },
            { status },
          );
        }),
      );
      set(time(), '10:00');
      fireEvent.click(save());
      await waitFor(() => {
        expect(sent).toHaveLength(1);
      });
      act(() => {
        sessionStore.setState({ accessToken: undefined });
        sessionStore.setState({ accessToken: 'next' });
      });
      const queryKey = getStandupGetSettingsQueryKey('team', 'WEB');
      page.queryClient.setQueryData(queryKey, settings());
      const { settings: reads } = page.api.reads;
      page.setAll('held');
      answer();
      await wait(100);
      expect(page.queryClient.getQueryData(queryKey)).toMatchObject({
        config: { localTime: '09:30' },
      });
      expect(page.api.reads.settings).toBe(reads);
      expect(document.body.innerHTML).not.toContain('23:59');
    },
  );
});

describe('the standup settings in any order of edits, saves, lost answers and lost connections', () => {
  it.each(Array.from({ length: 12 }, (_, n) => n + 1))(
    'replace nothing unseen, lose nothing typed and show only what is confirmed (seed %i)',
    async (seed) => {
      const page = await open();
      const next = seededRandom(seed);
      const pick = <T,>(items: readonly T[]) => items[Math.floor(next() * items.length)]!;
      // Few, so that both often choose the same.
      const times = ['09:30', '10:00', '11:00'] as const;
      const texts = ['Old first?', 'One?', 'Two?'] as const;
      /** By part, the values the person began from, agreed to replace, sent or found saved. */
      const seen: Record<'schedule' | 'questions', string[]> = { schedule: [], questions: [] };
      const wrong: string[] = [];
      const own = new Map<'schedule' | 'questions', string>();
      let overtaking: Partial<Config> | undefined;
      const lastSave = { status: 0 };
      const inForm = () => ({
        schedule: JSON.stringify({ ...berlin, localTime: time().value }),
        questions: JSON.stringify([question(1).value, 'Old second?']),
      });
      const inStore = () => {
        const { schedule, questions } = partsOf(config!);
        return { schedule: JSON.stringify(schedule), questions: JSON.stringify(questions) };
      };
      server.use(
        http.put(`*${URL}`, async ({ request }) => {
          const body = (await request.json()) as UpdateStandupConfigRequest;
          if (overtaking) write(overtaking);
          overtaking = undefined;
          const before = inStore();
          const count = replaced.length;
          const answer = receive(body);
          for (const part of ['schedule', 'questions'] as const) {
            const isReplaced = replaced.slice(count).includes(before[part]);
            if (isReplaced && !seen[part].includes(before[part])) wrong.push(before[part]);
            const sentPart = partsOf(body as Partial<Config>)[part];
            if (sentPart && ![403, 409].includes(answer.status))
              seen[part].push(JSON.stringify(sentPart));
          }
          lastSave.status = answer.status;
          return answer;
        }),
      );
      const edit = (part: 'schedule' | 'questions', input: HTMLInputElement, value: string) => {
        if (window() || input.value === value || input.disabled) return;
        if (!own.has(part)) seen[part] = [inForm()[part]];
        // Of a part that is taken back the form shows at once what is stored by now.
        const typed = JSON.stringify(
          part === 'schedule' ? { ...berlin, localTime: value } : [value, 'Old second?'],
        );
        set(input, value);
        // Taken back to where it began, with nothing sent since.
        if (new Set(seen[part]).size === 1 && seen[part][0] === typed) own.delete(part);
        else own.set(part, typed);
      };
      const theirs = (): Partial<Config> =>
        next() < 0.5
          ? { localTime: pick(times) }
          : {
              questions: [
                { id: idOf(201), text: pick(texts) },
                { id: idOf(202), text: 'Old second?' },
              ],
            };
      /** What was stored when the window opened. */
      let asked = inStore();
      const log: string[] = [];
      /** Each tells whether it has sent something. */
      const steps: Record<string, () => unknown> = {
        reads: () => {
          page.setAll(pick(['good', 'good', 'broken', 'unreachable'] as const));
        },
        saves: () => {
          saves = pick(['good', 'lost', 'broken'] as const);
        },
        reconnect: () => {
          page.reconnect();
        },
        event: () => {
          page.hear(PROJECT_CHANGED_EVENT, changed);
        },
        time: () => {
          edit('schedule', time(), pick(times));
        },
        text: () => {
          edit('questions', question(1), pick(texts));
        },
        theirs: () => {
          write(theirs());
        },
        // Taken, or given back: the page hears of it from a read or from a refused save.
        right: () => {
          canManage = next() < 0.6;
        },
        overtake: () => {
          overtaking = theirs();
        },
        save: () => {
          if (window() || save().disabled || !isInView(save())) return false;
          fireEvent.click(save());
          return true;
        },
        answer: () => {
          const shown = window();
          if (!shown) return false;
          const isMine = next() < 0.5;
          const button = within(shown).getByRole<HTMLButtonElement>('button', {
            name: isMine ? 'Save mine' : 'Keep theirs',
          });
          if (button.disabled) return false;
          const sections = within(shown)
            .getAllByRole('region')
            .map((one) => (one.ariaLabel === 'Questions' ? 'questions' : 'schedule'));
          for (const part of sections) {
            if (isMine) seen[part].push(asked[part]);
            else own.delete(part);
          }
          fireEvent.click(button);
          // Without the right it is not sent: the form says so.
          return isMine && mayEdit;
        },
      };
      for (let count = 0; count < 40; count += 1) {
        const name = pick([
          ...Object.keys(steps),
          'time',
          'text',
          'theirs',
          'right',
          'event',
          'save',
          'save',
          'answer',
        ]);
        log.push(name);
        const before = sent.length;
        const isSaving = steps[name]!() === true;
        if (isSaving) {
          await waitFor(() => {
            expect(sent.length).toBe(before + 1);
          });
        }
        await saved(page);
        await page.settled();
        if (isSaving && window()) asked = inStore();
        // A save that has succeeded leaves nothing of one's own.
        if (isSaving && lastSave.status === 200) {
          own.clear();
        }
        const where = `seed ${String(seed)}: ${log.join(', ')}`;
        expect(wrong, where).toEqual([]);
        const isConfirmed = page.api.confirmed.settings;
        expect(page.notices().length, where).toBe(isConfirmed ? 0 : 1);
        expect(save().disabled, where).toBe(!isConfirmed);
        expect(isInView(question(2)), where).toBe(isConfirmed);
        expect(time().disabled, where).toBe(!mayEdit);
        for (const part of ['schedule', 'questions'] as const) {
          if (own.has(part)) expect(inForm()[part], where).toBe(own.get(part));
          else if (isConfirmed && page.api.modes.settings === 'good' && name === 'event') {
            expect(inForm()[part], where).toBe(inStore()[part]);
          }
        }
      }
    },
    60_000,
  );
});
