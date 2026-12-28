import { onlineManager } from '@tanstack/react-query';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import {
  holdAnswer,
  holdExitAnimation,
  leaveFromAnotherTab,
  renderWithApi,
  startTestSession,
} from '@/shared/lib/testing';
import { toast } from '@/shared/ui/toast';
import { CreateGroupConversation } from './create-group-conversation';

vi.mock('@/shared/ui/toast', () => ({ toast: vi.fn() }));
const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));

// jsdom has no layout to scroll.
HTMLElement.prototype.scrollIntoView = vi.fn();

const uuid = (n: number): string => `0193a4f2-7c1d-7b3e-8f00-${n.toString(16).padStart(12, '0')}`;
const ME = uuid(1);
const PEOPLE = { Ann: uuid(0xa), Boris: uuid(0xb), Vera: uuid(0xc) };
type Name = keyof typeof PEOPLE;
const nameOf = (id: string) => Object.entries(PEOPLE).find(([, userId]) => userId === id)?.[0];

interface Sent {
  userIds: string[];
  clientRequestId: string;
}
type Answer = 'stored' | 'stored, answer lost' | 'not stored, answer lost' | 'forbidden';

let workspaces = 0;

/**
 * An api that keeps groups by key, as the real one does. The answers are taken in turn, then
 * everything is stored. `left`: the reader has left every group.
 */
function groupsApi(answers: Answer[] = []) {
  workspaces += 1;
  const slug = `team-${String(workspaces)}`;
  const groups = new Map<string, { channelId: string; userIds: string[] }>();
  const sent: Sent[] = [];
  const state = { left: false, listRequests: 0 };
  const respond = (request: Sent) => {
    const answer = answers.shift() ?? 'stored';
    sent.push(request);
    if (answer === 'not stored, answer lost') return HttpResponse.error();
    const earlier = groups.get(request.clientRequestId);
    if (!earlier && answer === 'forbidden') {
      return HttpResponse.json(
        { statusCode: 404, code: 'workspace.member_not_found', message: 'No' },
        { status: 404 },
      );
    }
    const isSame = earlier?.userIds.toSorted().join() === request.userIds.toSorted().join();
    if (earlier && (state.left || !isSame)) {
      const channelId = state.left ? null : earlier.channelId;
      return HttpResponse.json(
        {
          statusCode: 409,
          code: 'channel.client_request_id_reused',
          message: 'Used',
          error: 'Conflict',
          channelId,
        },
        { status: 409 },
      );
    }
    const group = earlier ?? { channelId: uuid(0x100 + groups.size), userIds: request.userIds };
    groups.set(request.clientRequestId, group);
    if (answer === 'stored, answer lost') return HttpResponse.error();
    return HttpResponse.json({ channelId: group.channelId }, { status: 201 });
  };
  const path = `*/api/workspaces/${slug}/group-conversations`;
  server.use(
    http.get('*/api/auth/me', () => HttpResponse.json({ id: ME, name: 'Me' })),
    http.get(`*/api/workspaces/${slug}/members`, () =>
      HttpResponse.json([
        { userId: ME, name: 'Me', role: 'OWNER' },
        ...Object.entries(PEOPLE).map(([name, userId]) => ({ userId, name, role: 'MEMBER' })),
      ]),
    ),
    http.get(path, () => {
      state.listRequests += 1;
      return HttpResponse.json(
        [...groups.values()].map(({ channelId, userIds }) => ({
          channelId,
          participants: userIds.map((userId) => ({ userId, name: nameOf(userId), active: true })),
          lastReadSeq: '0',
          unreadCount: 0,
          mentionCount: 0,
        })),
      );
    }),
    http.post(path, async ({ request }) => respond((await request.json()) as Sent)),
  );
  /** Who is in the groups that exist. */
  const made = () => [...groups.values()].map(({ userIds }) => userIds.map(nameOf).join(', '));
  /** Holds the answer to the next requests back. */
  const hold = (answer: () => Response = () => respond(sent.at(-1)!)) => {
    const held = holdAnswer(answer);
    server.use(
      http.post(path, async ({ request }) => {
        sent.push((await request.json()) as Sent);
        return held.handler();
      }),
    );
    return held;
  };
  return { slug, path, sent, made, state, hold, groupId: (n: number) => uuid(0x100 + n) };
}

function show(slug: string) {
  const user = userEvent.setup();
  const view = renderWithApi(<CreateGroupConversation key={slug} workspaceSlug={slug} />, {
    locale: 'en',
  });
  const box = (name: Name) => screen.findByRole('checkbox', { name });
  const press = (name: string) => user.click(screen.getByRole('button', { name }));
  return {
    user,
    view,
    box,
    open: () => press('New group conversation'),
    toggle: async (...names: Name[]) => {
      for (const name of names) await user.click(await box(name));
    },
    create: () => press('Create conversation'),
    cancel: () => press('Cancel'),
    closed: () =>
      waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      }),
  };
}

const SAME = /the same people won’t get a second one/;
const OTHER = /this one won’t be, and you will see that here/;
const EARLIER = 'A conversation with your earlier choice already exists';
const FAILED = 'Could not create the group conversation';
const doubt = () => screen.findByText(SAME);
const alertOf = (text: RegExp) => screen.getByText(text).closest('[data-slot="alert"]');
const toasts = () => vi.mocked(toast).mock.calls.map(([options]) => options.title);
const lastToast = () => vi.mocked(toast).mock.lastCall?.[0];
const chat = (slug: string, channelId: string) => `/workspaces/${slug}/channels/${channelId}`;

/** The clock stands still until moved: a slow machine must not run past the guard. */
function stopClock() {
  const now = performance.now();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(now);
  onTestFinished(() => {
    clock.mockRestore();
  });
  return () => clock.mockReturnValue(now + 1_000);
}

beforeEach(() => {
  vi.mocked(toast).mockClear();
  push.mockClear();
  window.history.replaceState(null, '', '/workspaces/team');
  startTestSession();
});

describe('creating a group conversation', () => {
  it('sends the chosen people with a key, opens the group and starts anew the next time', async () => {
    const api = groupsApi();
    const page = show(api.slug);
    await page.open();
    await page.toggle('Boris', 'Ann');
    // Not even a moment passes between the two.
    stopClock();
    await page.create();
    await page.closed();
    expect(api.sent).toEqual([
      { userIds: [PEOPLE.Ann, PEOPLE.Boris], clientRequestId: expect.any(String) as string },
    ]);
    expect(push).toHaveBeenCalledExactlyOnceWith(chat(api.slug, api.groupId(0)));
    expect(toast).not.toHaveBeenCalled();

    await page.open();
    expect(await page.box('Ann')).not.toBeChecked();
    await page.toggle('Ann', 'Boris');
    await page.create();
    await page.closed();
    // The same people again, on purpose: another group.
    expect(api.made()).toHaveLength(2);
  });

  it.each([
    ['at once', 0],
    ['however long it takes to close', 5_000],
  ])('makes one group for presses on a window that is closing, %s', async (_name, later) => {
    holdExitAnimation();
    const api = groupsApi();
    const page = show(api.slug);
    await page.open();
    await page.toggle('Ann', 'Boris');
    const button = screen.getByRole('button', { name: 'Create conversation' });
    const now = performance.now();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(now);
    onTestFinished(() => {
      clock.mockRestore();
    });
    await page.create();
    await waitFor(() => {
      expect(button.closest('[role="dialog"]')).toHaveAttribute('data-state', 'closed');
    });
    clock.mockReturnValue(now + later);
    // Still in the page, as during the animation in a browser.
    expect(button).toBeInTheDocument();
    expect(button).toBeDisabled();
    fireEvent.click(button);
    await waitFor(() => {
      expect(page.view.queryClient.isMutating()).toBe(0);
    });
    expect(api.sent).toHaveLength(1);
  });

  it('sends nothing from a window that was cancelled and is closing', async () => {
    holdExitAnimation();
    const api = groupsApi();
    const page = show(api.slug);
    await page.open();
    await page.toggle('Ann', 'Boris');
    const button = screen.getByRole('button', { name: 'Create conversation' });
    await page.cancel();
    expect(button).toBeInTheDocument();
    expect(button).toBeDisabled();
  });

  it('says why it was refused, and forgets a refusal that was seen', async () => {
    const api = groupsApi(['forbidden']);
    const page = show(api.slug);
    await page.open();
    await page.toggle('Ann', 'Boris');
    await page.create();
    expect(await screen.findByText(FAILED)).toBeVisible();
    expect(screen.queryByText(SAME)).not.toBeInTheDocument();
    expect(await page.box('Ann')).toBeChecked();
    await page.cancel();
    await page.open();
    expect(await page.box('Ann')).not.toBeChecked();
    expect(screen.queryByText(FAILED)).not.toBeInTheDocument();
  });
});

describe('creating again after a lost answer (UL-1038)', () => {
  it.each(['stored, answer lost', 'not stored, answer lost'] as const)(
    'makes one group with the second press (%s)',
    async (first) => {
      const api = groupsApi([first]);
      const page = show(api.slug);
      await page.open();
      await page.toggle('Ann', 'Boris');
      await page.create();
      expect(await doubt()).toBeVisible();
      expect(screen.queryByText(FAILED)).not.toBeInTheDocument();

      await page.create();
      await page.closed();
      expect(api.made()).toEqual(['Ann, Boris']);
      expect(api.sent[1]).toEqual(api.sent[0]);
      expect(push).toHaveBeenCalledExactlyOnceWith(chat(api.slug, api.groupId(0)));
    },
  );

  it('reads the list again after a lost answer: the group may be there', async () => {
    const api = groupsApi(['stored, answer lost']);
    const page = show(api.slug);
    await waitFor(() => {
      expect(api.state.listRequests).toBe(1);
    });
    await page.open();
    await page.toggle('Ann', 'Boris');
    await page.create();
    await doubt();
    await waitFor(() => {
      expect(api.state.listRequests).toBe(2);
    });
  });

  it('warns about other people before the press, and takes the warning back', async () => {
    const api = groupsApi(['stored, answer lost']);
    const page = show(api.slug);
    await page.open();
    await page.toggle('Ann', 'Boris');
    await page.create();
    await doubt();
    // Both texts are there for the height; the class hides one.
    expect(alertOf(SAME)).not.toHaveClass('invisible');
    expect(alertOf(OTHER)).toHaveClass('invisible');

    await page.toggle('Vera');
    expect(alertOf(OTHER)).not.toHaveClass('invisible');
    expect(alertOf(SAME)).toHaveClass('invisible');

    // Chosen again in another order: the same people.
    await page.toggle('Vera', 'Ann', 'Ann');
    expect(alertOf(OTHER)).toHaveClass('invisible');
    expect(api.sent).toHaveLength(1);
  });

  it('makes the group of the people chosen now when the earlier one was not made', async () => {
    const api = groupsApi(['not stored, answer lost']);
    const page = show(api.slug);
    await page.open();
    await page.toggle('Ann', 'Boris');
    await page.create();
    await doubt();
    await page.toggle('Vera');
    await page.create();
    await page.closed();
    expect(api.made()).toEqual(['Ann, Boris, Vera']);
    expect(api.sent[1]?.clientRequestId).toBe(api.sent[0]?.clientRequestId);
  });

  async function chooseOthersAfterLoss() {
    const api = groupsApi(['stored, answer lost']);
    const page = show(api.slug);
    await page.open();
    await page.toggle('Ann', 'Boris');
    await page.create();
    await doubt();
    await page.toggle('Boris', 'Vera');
    return { api, page };
  }

  it('says which group exists, and opens it', async () => {
    const { api, page } = await chooseOthersAfterLoss();
    await page.create();
    expect(await screen.findByText(EARLIER)).toBeVisible();
    expect(await screen.findByText(/It is with Ann, Boris\./)).toBeVisible();
    expect(screen.queryByText(OTHER)).not.toBeInTheDocument();
    expect(await page.box('Vera')).toBeChecked();
    expect(push).not.toHaveBeenCalled();

    await page.user.click(screen.getByRole('button', { name: 'Open conversation' }));
    await page.closed();
    expect(push).toHaveBeenCalledExactlyOnceWith(chat(api.slug, api.groupId(0)));
    expect(api.made()).toEqual(['Ann, Boris']);
    await page.open();
    expect(await page.box('Vera')).not.toBeChecked();
  });

  it.each([
    ['long names', 2, 'A'.repeat(30), /It is with A{30}, A{8}…\. A new one/],
    ['more than three names', 4, 'Al', /It is with Al, Al, Al…\. A new one/],
  ])('cuts %s, so that the link to the group stays in sight', async (_case, count, name, text) => {
    const { api, page } = await chooseOthersAfterLoss();
    const participants = ['a1', 'a2', 'a3', 'a4'].slice(0, count).map((end) => ({
      userId: `0197a000-0000-7000-8000-0000000000${end}`,
      name,
      active: true,
    }));
    const group = {
      channelId: api.groupId(0),
      participants,
      lastReadSeq: '0',
      unreadCount: 0,
      mentionCount: 0,
    };
    server.use(http.get(api.path, () => HttpResponse.json([group])));
    await page.create();
    expect(await screen.findByText(text)).toBeVisible();
  });

  it('makes a separate group only on a new press, not on a double click', async () => {
    const { api, page } = await chooseOthersAfterLoss();
    const passTheGuard = stopClock();
    await page.create();
    expect(await screen.findByText(EARLIER)).toBeVisible();
    await page.create();
    expect(api.sent).toHaveLength(2);

    passTheGuard();
    await page.create();
    await page.closed();
    expect(api.made()).toEqual(['Ann, Boris', 'Ann, Vera']);
    expect(push).toHaveBeenCalledExactlyOnceWith(chat(api.slug, api.groupId(1)));
  });

  it('says that the reader is no longer in the group that was made', async () => {
    const api = groupsApi(['stored, answer lost']);
    const page = show(api.slug);
    await page.open();
    await page.toggle('Ann', 'Boris');
    await page.create();
    await doubt();
    api.state.left = true;
    const passTheGuard = stopClock();
    await page.create();
    expect(await screen.findByText('The conversation was already created')).toBeVisible();
    expect(screen.getByText(/You are no longer in it/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Open conversation' })).not.toBeInTheDocument();
    // The key is settled: the next press makes a new group.
    api.state.left = false;
    passTheGuard();
    await page.create();
    await page.closed();
    expect(api.made()).toEqual(['Ann, Boris', 'Ann, Boris']);
  });

  it('keeps the doubt and the key through a refusal of a later try', async () => {
    const api = groupsApi(['not stored, answer lost', 'forbidden']);
    const page = show(api.slug);
    await page.open();
    await page.toggle('Ann', 'Boris');
    await page.create();
    await doubt();
    await page.create();
    // Two texts, one of them hidden: the reason goes with the warning.
    expect(await screen.findAllByText(FAILED)).toHaveLength(2);
    expect(screen.getByText(SAME)).toBeVisible();
    await page.create();
    await page.closed();
    expect(new Set(api.sent.map(({ clientRequestId }) => clientRequestId)).size).toBe(1);
  });

  it('opens again with the people sent last and the same key', async () => {
    const api = groupsApi(['stored, answer lost']);
    const page = show(api.slug);
    await page.open();
    await page.toggle('Ann', 'Boris');
    await page.create();
    await doubt();
    await page.cancel();
    await page.closed();

    await page.open();
    expect(await page.box('Ann')).toBeChecked();
    expect(await page.box('Vera')).not.toBeChecked();
    expect(alertOf(SAME)).not.toHaveClass('invisible');
    await page.create();
    await page.closed();
    expect(api.made()).toEqual(['Ann, Boris']);
  });

  it('does not claim another choice while the people are being loaded', async () => {
    const api = groupsApi(['stored, answer lost']);
    const first = show(api.slug);
    await first.open();
    await first.toggle('Ann', 'Boris');
    await first.create();
    await doubt();
    first.view.unmount();

    const held = holdAnswer(() => HttpResponse.error());
    server.use(http.get(`*/api/workspaces/${api.slug}/members`, held.handler));
    const second = show(api.slug);
    await second.open();
    await held.asked;
    expect(alertOf(OTHER)).toHaveClass('invisible');
    held.answer();
  });

  it('announces a second lost answer too, though the text is the same', async () => {
    const api = groupsApi(['not stored, answer lost', 'not stored, answer lost']);
    const page = show(api.slug);
    await page.open();
    await page.toggle('Ann', 'Boris');
    await page.create();
    await doubt();
    const first = screen.getByRole('alert');
    await page.toggle('Vera', 'Vera');
    expect(screen.getByRole('alert')).toBe(first);
    await page.create();
    await waitFor(() => {
      expect(first).not.toBeInTheDocument();
    });
    expect(screen.getByRole('alert')).toHaveTextContent(SAME);
  });

  it('keeps a message that has to scroll within reach of the keyboard', async () => {
    const api = groupsApi(['not stored, answer lost']);
    const page = show(api.slug);
    await page.open();
    await page.toggle('Ann', 'Boris');
    await page.create();
    await doubt();
    const message = screen.getByRole('group', { name: 'The conversation may already be created' });
    expect(message).toContainElement(screen.getByRole('alert'));
    expect(message).toHaveAttribute('tabindex', '0');
  });

  it('leaves the window of another workspace alone', async () => {
    const one = groupsApi(['stored, answer lost']);
    const first = show(one.slug);
    await first.open();
    await first.toggle('Ann', 'Boris');
    await first.create();
    await doubt();
    first.view.unmount();

    const other = groupsApi();
    const second = show(other.slug);
    await second.open();
    expect(await second.box('Ann')).not.toBeChecked();
    expect(screen.queryByText(SAME)).not.toBeInTheDocument();
    await second.toggle('Ann', 'Boris');
    await second.create();
    await second.closed();
    expect(other.sent[0]?.clientRequestId).not.toBe(one.sent[0]?.clientRequestId);
  });

  it('forgets the attempt with the session', async () => {
    const api = groupsApi(['stored, answer lost']);
    const page = show(api.slug);
    await page.open();
    await page.toggle('Ann', 'Boris');
    await page.create();
    await doubt();
    await page.cancel();
    await leaveFromAnotherTab({ nextUserSignsIn: true });
    await page.open();
    expect(await page.box('Ann')).not.toBeChecked();
    expect(screen.queryByText(SAME)).not.toBeInTheDocument();
  });

  it('sends at once when the browser is taken for offline, and never later by itself', async () => {
    onlineManager.setOnline(false);
    onTestFinished(() => {
      onlineManager.setOnline(true);
    });
    const api = groupsApi();
    // The people are read as usual.
    onlineManager.setOnline(true);
    const page = show(api.slug);
    await page.open();
    await page.toggle('Ann', 'Boris');
    onlineManager.setOnline(false);
    await page.create();
    await page.closed();
    expect(api.made()).toEqual(['Ann, Boris']);
  });
});

describe('a group created while the reader is elsewhere (UL-1038)', () => {
  async function closeWhileCreating(answer?: () => Response) {
    const api = groupsApi();
    const held = api.hold(answer);
    const page = show(api.slug);
    await page.open();
    await page.toggle('Ann', 'Boris');
    await page.create();
    await held.asked;
    expect(screen.getByRole('status')).toHaveTextContent('Creating…');
    expect(await page.box('Vera')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Create conversation' })).toBeDisabled();
    await page.cancel();
    await page.closed();
    return { api, page, answer: held.answer };
  }
  const refusal = (status: number, body: object) => () =>
    HttpResponse.json({ statusCode: status, message: 'No', error: 'No', ...body }, { status });
  const created = () => HttpResponse.json({ channelId: uuid(0x100) }, { status: 201 });

  it('is offered in a toast and moves nobody when the window is closed', async () => {
    const { api, answer } = await closeWhileCreating(created);
    answer();
    await waitFor(() => {
      expect(toasts()).toEqual(['Group conversation created']);
    });
    expect(push).not.toHaveBeenCalled();
    lastToast()?.action?.onClick();
    expect(push).toHaveBeenCalledExactlyOnceWith(chat(api.slug, uuid(0x100)));
  });

  it('is offered in a toast when another page was opened under the window', async () => {
    const api = groupsApi();
    const held = api.hold(created);
    const page = show(api.slug);
    await page.open();
    await page.toggle('Ann', 'Boris');
    await page.create();
    await held.asked;
    window.history.replaceState(null, '', '/workspaces/team/my-work');
    held.answer();
    await page.closed();
    expect(toasts()).toEqual(['Group conversation created']);
    expect(push).not.toHaveBeenCalled();
  });

  it('is offered in a toast after a switch to another workspace', async () => {
    const api = groupsApi();
    const held = api.hold(created);
    const page = show(api.slug);
    await page.open();
    await page.toggle('Ann', 'Boris');
    await page.create();
    await held.asked;
    page.view.unmount();
    held.answer();
    await waitFor(() => {
      expect(toasts()).toEqual(['Group conversation created']);
    });
    expect(push).not.toHaveBeenCalled();
  });

  it.each([
    [
      'lost',
      () => HttpResponse.error(),
      'The conversation may already be created',
      'The conversation may already be created',
    ],
    ['refused', refusal(404, { code: 'workspace.member_not_found' }), FAILED, FAILED],
    [
      'an earlier group',
      refusal(409, { code: 'channel.client_request_id_reused', channelId: uuid(0x100) }),
      EARLIER,
      EARLIER,
    ],
    [
      'a group the reader has left',
      refusal(409, { code: 'channel.client_request_id_reused', channelId: null }),
      'The conversation was already created',
      'The conversation was already created',
    ],
  ])('tells of an answer that is %s and keeps the choice', async (_name, respond, told, shown) => {
    const { page, answer } = await closeWhileCreating(respond);
    answer();
    await waitFor(() => {
      expect(toasts()).toEqual([told]);
    });
    await page.open();
    expect(await page.box('Ann')).toBeChecked();
    expect(await page.box('Vera')).not.toBeChecked();
    expect(within(screen.getByRole('dialog')).getAllByText(shown)[0]).toBeInTheDocument();
  });

  it('shows the request still running when opened again, and closes with it', async () => {
    const { api, page, answer } = await closeWhileCreating(created);
    await page.open();
    expect(await page.box('Ann')).toBeChecked();
    expect(await page.box('Ann')).toBeDisabled();
    answer();
    await page.closed();
    expect(push).toHaveBeenCalledExactlyOnceWith(chat(api.slug, uuid(0x100)));
    expect(toast).not.toHaveBeenCalled();
    await page.open();
    expect(await page.box('Ann')).not.toBeChecked();
  });

  it('says a failure once: in the window opened again', async () => {
    const { page, answer } = await closeWhileCreating(() => HttpResponse.error());
    await page.open();
    answer();
    expect(await doubt()).toBeVisible();
    expect(toast).not.toHaveBeenCalled();
  });

  it.each([
    ['before anyone signs in', false],
    ['after somebody else signed in', true],
  ])('is not told of after a sign-out, %s', async (_name, nextUserSignsIn) => {
    const { api, page, answer } = await closeWhileCreating(created);
    await leaveFromAnotherTab({ nextUserSignsIn });
    const { listRequests } = api.state;
    answer();
    await waitFor(() => {
      expect(page.view.queryClient.isMutating()).toBe(0);
    });
    expect(toast).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(api.state.listRequests).toBe(listRequests);
  });
});
