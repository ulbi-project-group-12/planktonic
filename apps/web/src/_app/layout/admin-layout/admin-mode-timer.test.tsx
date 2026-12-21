import type { ReactElement } from 'react';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { getAdminAuditQueryKey, getAdminSettingsQueryKey } from '@/shared/api';
import { createAdminHandlers } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi, type RenderWithApiOptions } from '@/shared/lib/testing';
import { AdminAccess } from './admin-access';
import { holdAnswer, leaveFromAnotherTab, startTestSession } from '@/shared/lib/testing';
import { getAdminModeQueryKey } from '@/shared/api';
import { AdminModePage } from '@/_pages/admin/mode';
import { AdminModeTimer } from './admin-mode-timer';

const renderRu = (ui: ReactElement, options: RenderWithApiOptions = {}) =>
  renderWithApi(ui, { locale: 'ru', ...options });

vi.mock('next/navigation', () => ({
  usePathname: () => '/admin/settings',
  useRouter: () => ({ push: vi.fn() }),
}));

const inAnHour = () => new Date(Date.now() + 60 * 60 * 1000);

function renderAdmin() {
  return renderRu(<AdminAccess>Admin content</AdminAccess>);
}

describe('AdminModeTimer', () => {
  it('exits the mode and drops back to the code screen', async () => {
    server.use(...createAdminHandlers({ role: 'platform_admin', modeUntil: inAnHour() }));
    const user = userEvent.setup();

    renderAdmin();
    await user.click(await screen.findByRole('button', { name: 'Выйти из Admin Mode' }));

    expect(
      await screen.findByRole('heading', { name: 'Администрирование платформы' }),
    ).toBeVisible();
    expect(screen.queryByText('Admin content')).not.toBeInTheDocument();
  });

  it('returns to the code screen when the deadline passes', async () => {
    server.use(
      ...createAdminHandlers({
        role: 'platform_admin',
        modeUntil: new Date(Date.now() + 1300),
      }),
    );

    renderAdmin();
    expect(await screen.findByText('Admin content')).toBeVisible();

    // The countdown reaches zero, the probe is re-fetched and the mock answers active:false.
    await waitFor(
      () => {
        expect(screen.getByRole('heading', { name: 'Администрирование платформы' })).toBeVisible();
      },
      { timeout: 4000 },
    );
    expect(screen.queryByText('Admin content')).not.toBeInTheDocument();
  });

  it('says so when the exit fails and keeps the button for a retry', async () => {
    server.use(
      // First match wins: the failing exit precedes the default admin handlers.
      http.delete('*/api/admin/mode', () => HttpResponse.error()),
      ...createAdminHandlers({ role: 'platform_admin', modeUntil: inAnHour() }),
    );
    const user = userEvent.setup();

    renderAdmin();
    const exit = await screen.findByRole('button', { name: 'Выйти из Admin Mode' });
    await user.click(exit);

    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось выйти из Admin Mode');
    expect(screen.getByText('Admin content')).toBeVisible();
    expect(exit).toBeEnabled();
  });

  it('drops the cached registry and journal when the mode closes', async () => {
    server.use(...createAdminHandlers({ role: 'platform_admin', modeUntil: inAnHour() }));
    const user = userEvent.setup();

    const { queryClient } = renderAdmin();
    await screen.findByText('Admin content');
    queryClient.setQueryData(getAdminSettingsQueryKey(), { settings: [] });
    queryClient.setQueryData(getAdminAuditQueryKey({}), { pages: [], pageParams: [] });
    await user.click(screen.getByRole('button', { name: 'Выйти из Admin Mode' }));

    await waitFor(() => {
      expect(queryClient.getQueryData(getAdminSettingsQueryKey())).toBeUndefined();
    });
    expect(queryClient.getQueryData(getAdminAuditQueryKey({}))).toBeUndefined();
  });
});

describe('an exit answered after the session ended', () => {
  it.each([
    ['before anyone signs in', false],
    ['after somebody else signed in', true],
  ])('writes no mode %s', async (_name, nextUserSignsIn) => {
    startTestSession();
    server.use(...createAdminHandlers({ role: 'platform_admin', modeUntil: inAnHour() }));
    const held = holdAnswer(() => HttpResponse.json({ active: false, expiresAt: null }));
    server.use(http.delete('*/api/admin/mode', held.handler));
    const { queryClient } = renderRu(<AdminModeTimer />);
    await userEvent.click(await screen.findByRole('button', { name: 'Выйти из Admin Mode' }));
    await held.asked;

    await leaveFromAnotherTab({ nextUserSignsIn });
    held.answer();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });

    // The probe still holds what it read before: the late answer did not replace it.
    expect(queryClient.getQueryData(getAdminModeQueryKey())).toMatchObject({ active: true });
  });
});

describe('a code accepted after the session ended', () => {
  it.each([
    ['before anyone signs in', false],
    ['after somebody else signed in', true],
  ])('writes no mode %s', async (_name, nextUserSignsIn) => {
    startTestSession();
    const held = holdAnswer(() =>
      HttpResponse.json({ active: true, expiresAt: inAnHour().toISOString() }),
    );
    server.use(http.post('*/api/admin/mode', held.handler));
    const { queryClient } = renderRu(<AdminModePage />);
    const user = userEvent.setup();
    await user.type(screen.getByRole('textbox'), '123456');
    await user.click(screen.getByRole('button', { name: 'Войти в Admin Mode' }));
    await held.asked;

    await leaveFromAnotherTab({ nextUserSignsIn });
    held.answer();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Войти в Admin Mode' })).toBeEnabled();
    });

    expect(queryClient.getQueryData(getAdminModeQueryKey())).toBeUndefined();
  });
});
