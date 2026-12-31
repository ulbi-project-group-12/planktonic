import type { QueryClient } from '@tanstack/react-query';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { AdminHiddenContext } from '@/entities/platform-admin';
import {
  getAdminAuditQueryKey,
  getAdminStatsQueryKey,
  getAdminUserQueryKey,
  getAdminUsersQueryKey,
  getAdminWorkspaceQueryKey,
  getAdminWorkspacesQueryKey,
} from '@/shared/api';
import { createAdminHandlers, mockAdminUser } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import {
  holdAnswer,
  holdCancelQueries,
  leaveFromAnotherTab,
  renderWithApi,
  startTestSession,
} from '@/shared/lib/testing';
import { AdminUserPage } from './admin-user-page';

let userId = '';
vi.mock('next/navigation', () => ({ useParams: () => ({ userId }) }));

const session = {
  id: '019a8f00-0000-7000-8000-ee0000000009',
  createdAt: '2026-11-19T08:00:00.000Z',
  lastUsedAt: '2026-11-20T10:00:00.000Z',
  expiresAt: '2026-12-19T08:00:00.000Z',
  current: false,
};
const boris = mockAdminUser(2, { name: 'Boris', email: 'boris@example.com', sessions: [session] });
const clara = mockAdminUser(3, {
  name: 'Clara',
  deactivatedAt: '2026-10-02T12:00:00.000Z',
  deactivationReason: 'Old reason',
});

let reads = 0;
let sent: { path: string; body: unknown }[] = [];
const openAdmin = (...users: ReturnType<typeof mockAdminUser>[]) => {
  server.use(
    ...createAdminHandlers({
      role: 'platform_admin',
      modeUntil: new Date(Date.now() + 60 * 60 * 1000),
      users: users.length > 0 ? users : [boris, clara],
    }),
  );
};
beforeEach(() => {
  userId = boris.id;
  reads = 0;
  sent = [];
  openAdmin();
  server.events.on('request:start', ({ request }) => {
    const path = new URL(request.url).pathname;
    if (!path.startsWith('/api/admin/users/')) return;
    if (request.method === 'GET') reads += 1;
    else
      void request
        .clone()
        .json()
        .then((body: unknown) => sent.push({ path, body }));
  });
});
afterEach(() => {
  server.events.removeAllListeners();
});

/** The held action has been answered, and what follows the answer has run. */
const settled = async (queryClient: QueryClient) => {
  await waitFor(() => {
    expect(queryClient.isMutating()).toBe(0);
  });
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
};

async function renderCard() {
  const result = renderWithApi(<AdminUserPage />);
  await screen.findByRole('heading', { level: 1, name: /Boris|Clara|Person/ });
  return result;
}

const button = (name: string) => screen.getByRole('button', { name });
const dialog = () => screen.getByRole('dialog');
const reasonField = () => within(dialog()).getByRole('textbox', { name: /Reason/ });
const confirm = (name: string) => userEvent.click(within(dialog()).getByRole('button', { name }));
const closed = () =>
  waitFor(() => {
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

async function ban(reason = 'Spam') {
  await userEvent.click(button('Block'));
  await userEvent.type(reasonField(), reason);
  await confirm('Block');
}

const refusal = (statusCode: number, code: string) =>
  HttpResponse.json({ statusCode, code, message: 'x' }, { status: statusCode });
const banAnswersWhenReleased = (handler: () => Promise<Response>) => {
  server.use(http.post('*/api/admin/users/:id/ban', handler));
};
const banAnswers = (answer: () => Response) => {
  server.use(http.post('*/api/admin/users/:id/ban', answer));
};

describe('actions on a user card', () => {
  it('blocks with the trimmed reason and shows the card of the answer without reading it again', async () => {
    await renderCard();
    await userEvent.click(button('Block'));
    expect(screen.getByRole('dialog', { name: 'Block this user?' })).toHaveTextContent(
      'If mail is on, the person gets a letter with your reason.',
    );
    await userEvent.type(reasonField(), '  Spam  ');
    await confirm('Block');
    await closed();

    expect(sent).toEqual([{ path: `/api/admin/users/${boris.id}/ban`, body: { reason: 'Spam' } }]);
    expect(screen.getByRole('status')).toHaveTextContent('The account is blocked.');
    expect(screen.getByText('Deactivated')).toBeVisible();
    expect(screen.getByText('No live sessions')).toBeVisible();
    expect(button('Unblock')).toHaveFocus();
    expect(screen.queryByRole('button', { name: 'Block' })).not.toBeInTheDocument();
    expect(reads).toBe(1);
  });

  it('unblocks, and says that the letter does not quote the reason', async () => {
    userId = clara.id;
    await renderCard();
    await userEvent.click(button('Unblock'));
    expect(dialog()).toHaveTextContent('the letter does not quote it');
    await userEvent.type(reasonField(), 'Appeal');
    await confirm('Unblock');
    await closed();

    expect(screen.getByRole('status')).toHaveTextContent('The account is not blocked.');
    expect(screen.queryByText('Deactivated')).not.toBeInTheDocument();
    expect(button('Block')).toHaveFocus();
    expect(reads).toBe(1);
  });

  it('signs out after a confirmation that names calls, and keeps the "as of" time', async () => {
    const { queryClient } = await renderCard();
    const readAt = queryClient.getQueryState(getAdminUserQueryKey(boris.id))!.dataUpdatedAt;
    await userEvent.click(button('Sign out everywhere'));
    expect(dialog()).toHaveTextContent('calls end too');
    expect(sent).toEqual([]);
    await userEvent.type(reasonField(), 'Lost laptop');
    await confirm('Sign out everywhere');
    await closed();

    expect(screen.getByRole('status')).toHaveTextContent('1 session ended.');
    expect(screen.getByText('No live sessions')).toBeVisible();
    expect(queryClient.getQueryState(getAdminUserQueryKey(boris.id))!.dataUpdatedAt).toBe(readAt);
    expect(button('Sign out everywhere')).toHaveFocus();
    expect(reads).toBe(1);
  });

  it.each([
    ['nothing', '', 'at least 3 characters'],
    ['spaces only', '     ', 'at least 3 characters'],
    ['two characters in spaces', '  ab  ', 'at least 3 characters'],
    ['501 characters', 'a'.repeat(501), 'within 500 characters'],
    ['a null character', 'abc\u0000', 'Must not contain a null character'],
  ])('sends nothing for %s', async (_, text, message) => {
    await renderCard();
    await userEvent.click(button('Block'));
    fireEvent.change(reasonField(), { target: { value: text } });
    await confirm('Block');

    expect(reasonField()).toHaveAccessibleDescription(expect.stringContaining(message));
    expect(reasonField()).toBeInvalid();
    expect(reasonField()).toHaveFocus();
    expect(sent).toEqual([]);
  });

  it('sends once on a double press and cannot be closed while it sends', async () => {
    const answer = holdAnswer(() => HttpResponse.json(boris));
    server.use(http.post('*/api/admin/users/:id/ban', answer.handler));
    await renderCard();
    await userEvent.click(button('Block'));
    await userEvent.type(reasonField(), 'Spam');
    const submit = within(dialog()).getByRole('button', { name: 'Block' });
    act(() => {
      submit.click();
      submit.click();
    });

    await answer.asked;
    await userEvent.keyboard('{Escape}');
    expect(dialog()).toBeVisible();
    expect(sent).toHaveLength(1);
    answer.answer();
    await closed();
  });

  it('closes on Escape, gives the focus back and keeps what was typed for that action', async () => {
    await renderCard();
    await userEvent.click(button('Block'));
    await userEvent.type(reasonField(), 'Half a sentence');
    await userEvent.keyboard('{Escape}');
    await closed();
    expect(button('Block')).toHaveFocus();

    await userEvent.click(button('Sign out everywhere'));
    expect(reasonField()).toHaveValue('');
    await userEvent.keyboard('{Escape}');
    await userEvent.click(button('Block'));
    expect(reasonField()).toHaveValue('Half a sentence');
  });

  it('drops the typed reason once it was used', async () => {
    await renderCard();
    await ban();
    await closed();
    await userEvent.click(button('Unblock'));
    await userEvent.type(reasonField(), 'Appeal');
    await confirm('Unblock');
    await closed();
    await userEvent.click(button('Block'));

    expect(reasonField()).toHaveValue('');
  });

  it('says so when another admin had blocked the account first', async () => {
    await renderCard();
    banAnswers(() =>
      HttpResponse.json({
        ...boris,
        deactivatedAt: '2026-12-01T00:00:00.000Z',
        deactivationReason: 'Theirs',
      }),
    );
    await ban();
    await closed();

    expect(screen.getByRole('status')).toHaveTextContent(
      'already blocked. Your reason was not recorded and no new letter was sent.',
    );
    expect(button('Unblock')).toBeVisible();
  });

  it.each([
    ['a platform admin', { platformRole: 'PLATFORM_ADMIN' as const }],
    ['the admin themselves', { sessions: [{ ...session, current: true }] }],
  ])('has no buttons for %s', async (_, part) => {
    openAdmin({ ...boris, ...part });
    await renderCard();

    expect(screen.queryByRole('button', { name: 'Block' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sign out everywhere' })).not.toBeInTheDocument();
  });

  it('shows nothing of a user who was deleted meanwhile', async () => {
    const { queryClient } = await renderCard();
    queryClient.setQueryData(getAdminUsersQueryKey({ sort: 'newest' }), {});
    banAnswers(() => refusal(404, 'admin.user_not_found'));
    await ban();

    expect(await screen.findByText('There is no such user')).toBeVisible();
    expect(screen.queryByText('boris@example.com')).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(queryClient.getQueryData(getAdminUserQueryKey(boris.id))).toBeUndefined();
    expect(queryClient.getQueryData(getAdminUsersQueryKey({ sort: 'newest' }))).toBeUndefined();
  });

  it.each([
    [403, 'platform.two_factor_required', 'Turn on two-factor authentication'],
    [403, 'admin.user_protected', 'A platform admin cannot be banned or signed out here.'],
    [429, 'request.rate_limited', 'You are going too fast.'],
  ])('shows a refusal %i %s and keeps the reason', async (status, code, text) => {
    await renderCard();
    banAnswers(() => refusal(status, code));
    await ban();

    const alert = await within(dialog()).findByRole('alert');
    expect(alert).toHaveTextContent(text);
    expect(alert).not.toHaveTextContent('The result is unknown');
    expect(reasonField()).toHaveValue('Spam');
    expect(reasonField()).toHaveFocus();
    expect(sent).toHaveLength(1);
  });

  it.each([
    ['a lost network', () => HttpResponse.error(), 'Check your internet connection'],
    ['a 500', () => refusal(500, 'server.internal'), 'The server answered with an error'],
    [
      'a 503 without a body',
      () => new HttpResponse(null, { status: 503 }),
      'answered with an error',
    ],
  ])('after %s says that the result is unknown', async (_, answer, text) => {
    const { queryClient } = await renderCard();
    queryClient.setQueryData(getAdminStatsQueryKey(), {});
    banAnswers(answer);
    await ban();

    const alert = await within(dialog()).findByRole('alert');
    expect(alert).toHaveTextContent(text);
    expect(alert).toHaveTextContent('The result is unknown');
    expect(alert).toHaveTextContent('It may have been done. Repeating is safe');
    expect(reasonField()).toHaveValue('Spam');
    expect(queryClient.getQueryData(getAdminStatsQueryKey())).toBeUndefined();
  });

  it('shows an issue of the api by the field', async () => {
    await renderCard();
    banAnswers(() =>
      HttpResponse.json(
        {
          statusCode: 400,
          code: 'validation.failed',
          message: 'x',
          issues: [{ path: 'reason', code: 'validation.null_character', message: 'x' }],
        },
        { status: 400 },
      ),
    );
    await ban();

    await waitFor(() => {
      expect(reasonField()).toBeInvalid();
    });
    expect(within(dialog()).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('drops the other reads that show the state of the user', async () => {
    const { queryClient } = await renderCard();
    const stale = [
      getAdminUsersQueryKey({ sort: 'newest' }),
      getAdminStatsQueryKey(),
      getAdminAuditQueryKey({ limit: '50' }),
      getAdminWorkspaceQueryKey('some'),
    ];
    const kept = [getAdminWorkspacesQueryKey({ sort: 'newest' }), getAdminUserQueryKey(clara.id)];
    for (const key of [...stale, ...kept]) queryClient.setQueryData(key, {});
    await ban();
    await closed();

    for (const key of stale) expect(queryClient.getQueryData(key)).toBeUndefined();
    for (const key of kept) expect(queryClient.getQueryData(key)).toBeDefined();
  });

  it('keeps a Refresh asked before the action from landing over its answer', async () => {
    const answer = holdAnswer(() => HttpResponse.json(boris));
    const { queryClient } = await renderCard();
    server.use(http.get('*/api/admin/users/:id', answer.handler, { once: true }));
    await userEvent.click(button('Refresh'));
    await answer.asked;
    await ban();
    await closed();
    answer.answer();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));

    expect(queryClient.getQueryData(getAdminUserQueryKey(boris.id))).toMatchObject({
      deactivationReason: 'Spam',
    });
  });

  const late = [
    ['a success', () => HttpResponse.json({ ...boris, name: 'Of the last admin' })],
    ['a deleted user', () => refusal(404, 'admin.user_not_found')],
  ] as const;

  it.each(late)('drops %s that comes after the session changed', async (_, respond) => {
    const answer = holdAnswer(respond);
    banAnswersWhenReleased(answer.handler);
    startTestSession();
    const { queryClient } = await renderCard();
    const cancel = vi.spyOn(queryClient, 'cancelQueries');
    await ban();
    await answer.asked;
    await act(() => leaveFromAnotherTab());
    answer.answer();
    await settled(queryClient);

    // Not even the reads of the new session are cancelled.
    expect(cancel).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(getAdminUserQueryKey(boris.id))).toMatchObject({
      name: 'Boris',
    });
  });

  it.each(late)('drops %s when the session changes before its write', async (_, respond) => {
    banAnswers(respond);
    startTestSession();
    const { queryClient } = await renderCard();
    const cancel = holdCancelQueries(queryClient);
    await ban();
    await waitFor(() => {
      expect(cancel.cancel).toHaveBeenCalled();
    });
    await act(() => leaveFromAnotherTab());
    cancel.release();
    await settled(queryClient);

    expect(queryClient.getQueryData(getAdminUserQueryKey(boris.id))).toMatchObject({
      name: 'Boris',
    });
  });

  it.each([
    ['ban', 'Block'],
    ['sign-out', 'Sign out everywhere'],
  ])('does not bring back a card taken out before the answer of a %s', async (path, name) => {
    const answer = holdAnswer(() =>
      HttpResponse.json(path === 'ban' ? boris : { revokedCount: 1 }),
    );
    server.use(http.post(`*/api/admin/users/:id/${path}`, answer.handler));
    const { queryClient, unmount } = await renderCard();
    await userEvent.click(button(name));
    await userEvent.type(reasonField(), 'Spam');
    await confirm(name);
    await answer.asked;
    unmount();
    queryClient.removeQueries({ queryKey: getAdminUserQueryKey(boris.id) });
    answer.answer();
    await settled(queryClient);

    expect(queryClient.getQueryData(getAdminUserQueryKey(boris.id))).toBeUndefined();
  });

  it('announces the outcome of each action although the dialog hides the page', async () => {
    await renderCard();
    for (const [name, text] of [
      ['Sign out everywhere', '1 session ended.'],
      ['Block', 'The account is blocked.'],
      ['Unblock', 'The account is not blocked.'],
    ] as const) {
      await userEvent.click(button(name));
      // Found by role without `hidden`: nothing above it is hidden from a screen reader.
      expect(screen.getByRole('status')).toHaveAttribute('aria-live', 'polite');
      await userEvent.type(reasonField(), 'Spam');
      await confirm(name);
      await closed();
      expect(screen.getByRole('status')).toHaveTextContent(text);
    }
  });

  it('shows the reason of a block, and none once unblocked', async () => {
    userId = clara.id;
    await renderCard();
    expect(screen.getByRole('heading', { name: 'Reason for the block' })).toBeVisible();
    expect(screen.getByText('Old reason')).toBeVisible();

    await userEvent.click(button('Unblock'));
    await userEvent.type(reasonField(), 'Appeal');
    await confirm('Unblock');
    await closed();

    expect(screen.queryByText('Old reason')).not.toBeInTheDocument();
    expect(screen.queryByText('Reason for the block')).not.toBeInTheDocument();
  });

  it('keeps the dialog and the reason of one user away from another', async () => {
    const view = await renderCard();
    const show = async (id: string, name: string) => {
      userId = id;
      view.rerender(<AdminUserPage />);
      await screen.findByRole('heading', { level: 1, name });
    };
    // Both cards cached, so the switch draws at once.
    await show(clara.id, 'Clara');
    await show(boris.id, 'Boris');
    await userEvent.click(button('Sign out everywhere'));
    await userEvent.type(reasonField(), 'for Boris');
    await show(clara.id, 'Clara');

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await userEvent.click(button('Sign out everywhere'));
    expect(reasonField()).toHaveValue('');
  });

  it('moves the focus to the text that says the user is gone', async () => {
    await renderCard();
    banAnswers(() => refusal(404, 'admin.user_not_found'));
    await ban();

    const text = await screen.findByText('There is no such user');
    await waitFor(() => {
      expect(text.parentElement).toHaveFocus();
    });
  });

  it('keeps a Refresh asked before the action from bringing a deleted user back', async () => {
    const answer = holdAnswer(() => HttpResponse.json(boris));
    const { queryClient } = await renderCard();
    server.use(http.get('*/api/admin/users/:id', answer.handler, { once: true }));
    await userEvent.click(button('Refresh'));
    await answer.asked;
    banAnswers(() => refusal(404, 'admin.user_not_found'));
    await ban();
    await screen.findByText('There is no such user');
    answer.answer();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));

    expect(queryClient.getQueryData(getAdminUserQueryKey(boris.id))).toBeUndefined();
    expect(screen.queryByText('boris@example.com')).not.toBeInTheDocument();
  });

  it('takes the outcome off the card at a Refresh', async () => {
    await renderCard();
    await ban();
    await closed();
    await userEvent.click(button('Refresh'));

    await waitFor(() => {
      expect(screen.getByRole('status')).toBeEmptyDOMElement();
    });
  });

  it('opens a dialog with no earlier outcome or refusal', async () => {
    await renderCard();
    banAnswers(() => refusal(429, 'request.rate_limited'));
    await ban();
    await within(dialog()).findByRole('alert');
    await userEvent.keyboard('{Escape}');
    await closed();
    await userEvent.click(button('Block'));
    expect(within(dialog()).queryByRole('alert')).not.toBeInTheDocument();
    await userEvent.keyboard('{Escape}');

    await userEvent.click(button('Sign out everywhere'));
    await userEvent.type(reasonField(), 'Lost');
    await confirm('Sign out everywhere');
    await closed();
    expect(screen.getByRole('status')).toHaveTextContent('1 session ended.');
    await userEvent.click(button('Block'));
    await userEvent.keyboard('{Escape}');
    await closed();

    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('keeps the field as it was sent while the answer is on its way', async () => {
    const answer = holdAnswer(() => HttpResponse.json(boris));
    server.use(http.post('*/api/admin/users/:id/ban', answer.handler));
    await renderCard();
    await ban();
    await answer.asked;

    expect(reasonField()).toHaveAttribute('readonly');
    answer.answer();
    await closed();
  });

  it('hides the dialog while the admin content is hidden, and brings it back', async () => {
    function Gate() {
      const [hidden, setHidden] = useState(false);
      hide = setHidden;
      return (
        <AdminHiddenContext value={hidden}>
          <AdminUserPage />
        </AdminHiddenContext>
      );
    }
    let hide: (value: boolean) => void = () => undefined;
    renderWithApi(<Gate />);
    await userEvent.click(await screen.findByRole('button', { name: 'Block' }));
    await userEvent.type(reasonField(), 'Spam');

    act(() => {
      hide(true);
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    act(() => {
      hide(false);
    });
    expect(reasonField()).toHaveValue('Spam');
  });

  it('keeps the typed reason for longer than the cache keeps an unused entry', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime.bind(vi) });
    renderWithApi(<AdminUserPage />);
    await user.click(await screen.findByRole('button', { name: 'Block' }));
    await user.type(reasonField(), 'Spam');
    await user.keyboard('{Escape}');
    await act(() => vi.advanceTimersByTimeAsync(60 * 60 * 1000));
    await user.click(button('Block'));

    expect(reasonField()).toHaveValue('Spam');
  });

  describe('an answer that is overtaken', () => {
    const staleText = 'so this card may be out of date';
    const blockedBoris = {
      ...boris,
      deactivatedAt: '2026-12-01T00:00:00.000Z',
      deactivationReason: 'Spam',
      sessions: [],
    };

    async function send(name: string) {
      await userEvent.click(button(name));
      await userEvent.type(reasonField(), 'Spam');
      await confirm(name);
    }

    /** The first answer of an action is held; the next ones are the mock's own. */
    function holdFirst(path: string, body: object) {
      const held = holdAnswer(() => HttpResponse.json(body));
      server.use(http.post(`*/api/admin/users/:id/${path}`, held.handler, { once: true }));
      return held;
    }

    /** A new Admin Mode period: the admin data is removed and the card is read again. */
    async function readAgain(view: Awaited<ReturnType<typeof renderCard>>) {
      view.unmount();
      view.queryClient.removeQueries({ queryKey: getAdminUserQueryKey(userId) });
      const next = renderWithApi(<AdminUserPage />, { queryClient: view.queryClient });
      await screen.findByRole('heading', { level: 1, name: /Boris|Clara/ });
      return next;
    }

    it('keeps a Refresh that ends before the answer, with its own time', async () => {
      const refresh = holdAnswer(() => HttpResponse.json({ ...boris, name: 'Boris Fresh' }));
      const signOut = holdFirst('sign-out', { revokedCount: 1 });
      const { queryClient } = await renderCard();
      const key = getAdminUserQueryKey(boris.id);
      server.use(http.get('*/api/admin/users/:id', refresh.handler, { once: true }));
      await userEvent.click(button('Refresh'));
      await refresh.asked;
      await send('Sign out everywhere');
      await signOut.asked;
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      refresh.answer();
      await screen.findByRole('heading', { name: 'Boris Fresh', hidden: true });
      const freshAt = queryClient.getQueryState(key)!.dataUpdatedAt;
      signOut.answer();
      await closed();

      expect(screen.getByRole('heading', { name: 'Boris Fresh' })).toBeVisible();
      expect(screen.getByText('No live sessions')).toBeVisible();
      expect(screen.getByRole('status')).toHaveTextContent('1 session ended.');
      expect(queryClient.getQueryState(key)!.dataUpdatedAt).toBe(freshAt);
    });

    it.each([
      ['block', 'ban', 'Block', 'Unblock', () => boris.id, blockedBoris],
      ['unblock', 'unban', 'Unblock', 'Block', () => clara.id, { ...clara, deactivatedAt: null }],
    ])(
      'does not put a late %s over the action made after it',
      async (_, path, name, nextName, id, body) => {
        userId = id();
        // The server has made the first change; only its answer is late.
        openAdmin(
          path === 'ban' ? { ...boris, ...blockedBoris } : { ...clara, deactivatedAt: null },
        );
        server.use(
          http.get(
            '*/api/admin/users/:id',
            () => HttpResponse.json(path === 'ban' ? boris : clara),
            { once: true },
          ),
        );
        const late = holdFirst(path, body);
        const view = await renderCard();
        await send(name);
        await late.asked;
        await readAgain(view);
        await send(nextName);
        await closed();
        late.answer();

        expect(await screen.findByRole('alert')).toHaveTextContent(staleText);
        expect(screen.queryByRole('button', { name: nextName })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
        expect(
          screen.queryByText(userId === boris.id ? 'boris@example.com' : clara.email),
        ).not.toBeInTheDocument();
        // Nothing reads by itself; Refresh does, and the card is back as the server has it.
        expect(reads).toBe(2);
        await userEvent.click(button('Refresh'));
        expect(await screen.findByRole('button', { name })).toBeVisible();
        expect(reads).toBe(3);
      },
    );

    it('does not put a late sign-out over a card read after it was sent', async () => {
      const late = holdFirst('sign-out', { revokedCount: 1 });
      const view = await renderCard();
      await send('Sign out everywhere');
      await late.asked;
      await readAgain(view);
      expect(screen.getByText('Created')).toBeVisible();
      late.answer();

      expect(await screen.findByRole('alert')).toHaveTextContent(staleText);
      expect(screen.queryByText('boris@example.com')).not.toBeInTheDocument();
      expect(reads).toBe(2);
    });

    it('takes an unwatched card out of the cache, for the next visit to read', async () => {
      const late = holdFirst('ban', blockedBoris);
      const view = await renderCard();
      await send('Block');
      await late.asked;
      const next = await readAgain(view);
      next.unmount();
      late.answer();
      await settled(view.queryClient);

      expect(view.queryClient.getQueryState(getAdminUserQueryKey(boris.id))).toBeUndefined();
    });

    it('says so when the answer comes while the card is being read again', async () => {
      const late = holdFirst('ban', blockedBoris);
      const view = await renderCard();
      await send('Block');
      await late.asked;
      view.unmount();
      view.queryClient.removeQueries({ queryKey: getAdminUserQueryKey(boris.id) });
      const read = holdAnswer(() => HttpResponse.json(boris));
      server.use(http.get('*/api/admin/users/:id', read.handler, { once: true }));
      renderWithApi(<AdminUserPage />, { queryClient: view.queryClient });
      await read.asked;
      late.answer();

      expect(await screen.findByRole('alert')).toHaveTextContent(staleText);
      read.answer();
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(screen.queryByText('boris@example.com')).not.toBeInTheDocument();
    });
  });

  it('takes no focus for a card opened for a user who is already gone', async () => {
    userId = '019a8f00-0000-7000-8000-00000000ffff';
    renderWithApi(<AdminUserPage />);
    await screen.findByText('There is no such user');
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));

    expect(document.body).toHaveFocus();
  });

  it('shows no reason of a block on an open account', async () => {
    openAdmin({ ...boris, deactivationReason: 'Left over' });
    await renderCard();

    expect(screen.queryByText('Left over')).not.toBeInTheDocument();
  });

  it('speaks Russian', async () => {
    renderWithApi(<AdminUserPage />, { locale: 'ru' });
    await userEvent.click(await screen.findByRole('button', { name: 'Заблокировать' }));

    expect(screen.getByRole('dialog', { name: 'Заблокировать пользователя?' })).toHaveTextContent(
      'Если почта на сервере включена, человек получит письмо с вашей причиной.',
    );
  });
});
