import type { ReactElement } from 'react';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { createQueryClient, getAdminAuditQueryOptions, getAdminModeQueryKey } from '@/shared/api';
import {
  createAdminHandlers,
  MOCK_ADMIN_CODE,
  MOCK_ADMIN_RATE_LIMITED_CODE,
} from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi, type RenderWithApiOptions } from '@/shared/lib/testing';
import { AdminAccess } from './admin-access';

const renderRu = (ui: ReactElement, options: RenderWithApiOptions = {}) =>
  renderWithApi(ui, { locale: 'ru', ...options });

vi.mock('next/navigation', () => ({
  usePathname: () => '/admin/settings',
  useRouter: () => ({ push: vi.fn() }),
}));

const inAnHour = () => new Date(Date.now() + 60 * 60 * 1000);
const aMinuteAgo = () => new Date(Date.now() - 60 * 1000);

/** A client whose cache already holds the answer of an earlier, successful mode probe. */
function withCachedMode() {
  const queryClient = createQueryClient({ retry: false });
  queryClient.setQueryData(
    getAdminModeQueryKey(),
    { active: true, expiresAt: inAnHour().toISOString() },
    { updatedAt: Date.now() - 60 * 60 * 1000 },
  );
  return queryClient;
}

function renderAdmin(options: RenderWithApiOptions = {}) {
  return renderRu(<AdminAccess>Admin content</AdminAccess>, options);
}

describe('AdminAccess', () => {
  it('shows the 404 page to a user without the platform role', async () => {
    // The default mock answers 404 to every /api/admin/* route, like the api does.
    renderAdmin();

    expect(await screen.findByRole('heading', { name: '404' })).toBeVisible();
    expect(screen.queryByText('Admin content')).not.toBeInTheDocument();
  });

  it('shows the code screen to a platform admin with the mode closed', async () => {
    server.use(...createAdminHandlers({ role: 'platform_admin' }));

    renderAdmin();

    expect(
      await screen.findByRole('heading', { name: 'Администрирование платформы' }),
    ).toBeVisible();
    expect(screen.getByRole('textbox')).toBeVisible();
    expect(screen.queryByText('Admin content')).not.toBeInTheDocument();
  });

  it('shows the children, the nav and the timer while the mode is open', async () => {
    server.use(...createAdminHandlers({ role: 'platform_admin', modeUntil: inAnHour() }));

    renderAdmin();

    expect(await screen.findByText('Admin content')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Выйти из Admin Mode' })).toBeVisible();
    expect(screen.getByRole('tab', { name: 'Настройки' })).toBeVisible();
    expect(screen.getByRole('tab', { name: 'Журнал' })).toBeVisible();
    expect(screen.getByRole('tab', { name: 'ИИ-модели' })).toBeDisabled();
  });

  it('opens the area after the right code', async () => {
    server.use(...createAdminHandlers({ role: 'platform_admin' }));
    const user = userEvent.setup();

    renderAdmin();
    await user.type(await screen.findByRole('textbox'), MOCK_ADMIN_CODE);
    await user.click(screen.getByRole('button', { name: 'Войти в Admin Mode' }));

    expect(await screen.findByText('Admin content')).toBeVisible();
  });

  it('reports a wrong code', async () => {
    server.use(...createAdminHandlers({ role: 'platform_admin' }));
    const user = userEvent.setup();

    renderAdmin();
    await user.type(await screen.findByRole('textbox'), '123456');
    await user.click(screen.getByRole('button', { name: 'Войти в Admin Mode' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('неверный');
    expect(screen.queryByText('Admin content')).not.toBeInTheDocument();
  });

  it('locks the form while the api rate-limits the attempts', async () => {
    server.use(...createAdminHandlers({ role: 'platform_admin' }));
    const user = userEvent.setup();

    renderAdmin();
    await user.type(await screen.findByRole('textbox'), MOCK_ADMIN_RATE_LIMITED_CODE);
    await user.click(screen.getByRole('button', { name: 'Войти в Admin Mode' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Слишком много попыток');
    expect(screen.getByRole('button', { name: 'Войти в Admin Mode' })).toBeDisabled();
  });

  it('drops back to the code screen when a platform request answers mode required', async () => {
    // The mode is open when the page renders, then expires: the next platform request answers
    // 403 platform.admin_mode_required and the gate must revert to the code screen on its own.
    server.use(...createAdminHandlers({ role: 'platform_admin', modeUntil: inAnHour() }));
    const { queryClient } = renderAdmin();
    expect(await screen.findByText('Admin content')).toBeVisible();

    server.use(...createAdminHandlers({ role: 'platform_admin', modeUntil: aMinuteAgo() }));
    await expect(queryClient.query(getAdminAuditQueryOptions())).rejects.toMatchObject({
      status: 403,
    });

    expect(
      await screen.findByRole('heading', { name: 'Администрирование платформы' }),
    ).toBeVisible();
    expect(screen.queryByText('Admin content')).not.toBeInTheDocument();
  });

  it('closes an open area when a refetch answers 404', async () => {
    server.use(http.get('/api/admin/mode', () => new HttpResponse(null, { status: 404 })));

    const { queryClient } = renderAdmin({ queryClient: withCachedMode() });

    expect(await screen.findByRole('heading', { name: '404' })).toBeVisible();
    expect(screen.queryByText('Admin content')).not.toBeInTheDocument();
    expect(queryClient.getQueryState(getAdminModeQueryKey())?.data).toBeUndefined();
  });

  it('shows an error with a retry when the probe fails', async () => {
    server.use(http.get('/api/admin/mode', () => new HttpResponse(null, { status: 500 })));

    renderAdmin();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Не удалось проверить доступ администратора',
    );
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeVisible();
  });

  it('offers sign-in when the session is missing', async () => {
    server.use(http.get('/api/admin/mode', () => new HttpResponse(null, { status: 401 })));

    renderAdmin();

    expect(await screen.findByRole('link', { name: 'Войти' })).toHaveAttribute(
      'href',
      '/login?next=%2Fadmin%2Fsettings',
    );
  });
});
