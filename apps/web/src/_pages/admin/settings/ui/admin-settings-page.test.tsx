import type { ReactElement } from 'react';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { describe, expect, it } from 'vitest';
import { AdminHiddenContext } from '@/entities/platform-admin';
import { type AdminSettings200, getAdminSettingsQueryKey } from '@/shared/api';
import { createAdminHandlers } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { goOffline, renderWithApi, type RenderWithApiOptions } from '@/shared/lib/testing';
import { AdminSettingsPage } from './admin-settings-page';

const inAnHour = () => new Date(Date.now() + 60 * 60 * 1000);

const renderPage = (ui: ReactElement = <AdminSettingsPage />, options: RenderWithApiOptions = {}) =>
  renderWithApi(ui, { locale: 'en', ...options });

/** Seeds an open admin session so `GET /admin/settings` answers the registry. */
const asAdmin = () => {
  server.use(...createAdminHandlers({ role: 'platform_admin', modeUntil: inAnHour() }));
};

async function findSetting(key: string) {
  return screen.findByText(key);
}

describe('AdminSettingsPage', () => {
  it('shows a loading state and then the registry grouped by category', async () => {
    asAdmin();
    renderPage();
    expect(screen.getByRole('status')).toBeInTheDocument();

    expect(await screen.findByRole('heading', { name: 'Registration' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Mail' })).toBeInTheDocument();
    await findSetting('access.registration_mode');
    expect(screen.getByText('Observability')).toBeInTheDocument();
  });

  it('shows an error alert with retry when loading fails', async () => {
    server.use(
      http.get('*/api/admin/settings', () =>
        HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
      ),
    );
    renderPage();
    expect(await screen.findByText('Could not load settings')).toBeInTheDocument();
  });

  it('marks a setting nothing reads as not applied, shows the hint and no editor (UL-919)', async () => {
    asAdmin();
    renderPage();
    const key = await findSetting('access.registration_mode');
    const row = key.closest('li') as HTMLElement;

    expect(within(row).getByText('Not applied yet')).toBeInTheDocument();
    expect(
      within(row).getByText(/Nothing in the product reads this setting yet/),
    ).toBeInTheDocument();
    // The shown value may not be the one in force.
    expect(
      within(row).getByText(/The product may use a different fixed value/),
    ).toBeInTheDocument();
    expect(within(row).queryByText(/A value saved earlier/)).not.toBeInTheDocument();
    // The value renders as read-only text: no select, no input, and Save never appears.
    expect(within(row).getByText('open')).toBeInTheDocument();
    expect(within(row).queryByLabelText('access.registration_mode')).not.toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });

  it('tells how to remove a value stored before the setting was marked', async () => {
    asAdmin();
    const { queryClient } = renderPage();
    await findSetting('access.registration_mode');
    act(() => {
      queryClient.setQueryData<AdminSettings200>(getAdminSettingsQueryKey(), (data) => ({
        settings: data!.settings.map((item) =>
          item.key === 'access.registration_mode'
            ? { ...item, value: 'closed', source: 'db' as const, version: 1 }
            : item,
        ),
      }));
    });

    expect(await screen.findByText(/A value saved earlier is still stored/)).toBeInTheDocument();
    const row = screen.getByText('access.registration_mode').closest('li') as HTMLElement;
    expect(within(row).getByText('closed')).toBeInTheDocument();
    expect(within(row).getByText(/A value saved earlier is still stored/)).toBeInTheDocument();
  });

  it('marks every not-applied shape read-only: switch, json editor and checkbox group', async () => {
    asAdmin();
    renderPage();
    await findSetting('integrations.github_enabled');
    // A boolean row renders no switch, an object row no JSON editor, a bool-map no checkboxes.
    expect(screen.queryByRole('switch', { name: 'integrations.github_enabled' })).toBeNull();
    expect(screen.queryByLabelText('features.flags')).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'github' })).not.toBeInTheDocument();
    expect(screen.getAllByText('Not applied yet').length).toBeGreaterThan(3);
  });

  it('does not mark a setting that has a reader, and keeps its editor', async () => {
    asAdmin();
    renderPage();
    const key = await findSetting('access.invite_ttl_hours');
    const row = key.closest('li') as HTMLElement;
    expect(within(row).queryByText('Not applied yet')).not.toBeInTheDocument();
    expect(within(row).getByLabelText('access.invite_ttl_hours')).toBeInTheDocument();
  });

  it('marks env-locked keys and hides their editors', async () => {
    asAdmin();
    renderPage();
    await findSetting('files.max_size_mb');
    expect(screen.getByText('Set via SETTING_FILES__MAX_SIZE_MB')).toBeInTheDocument();
    // The env-locked number renders its value as text, with no input.
    expect(screen.queryByLabelText('files.max_size_mb')).not.toBeInTheDocument();
    expect(screen.getByText('100')).toBeInTheDocument();
  });

  it('masks secrets — never renders an editor, only isSet state', async () => {
    asAdmin();
    renderPage();
    await findSetting('security.jwt_access_secret');
    expect(screen.getAllByText('Secret is set').length).toBeGreaterThan(0);
    expect(screen.queryByLabelText('security.jwt_access_secret')).not.toBeInTheDocument();
  });

  it('saves a boolean switch: PUT is sent and the draft clears', async () => {
    asAdmin();
    const { queryClient } = renderPage();
    await findSetting('security.password_breach_check');

    const toggle = screen.getByRole('switch', { name: 'security.password_breach_check' });
    expect(toggle).toHaveAttribute('data-state', 'checked');
    await userEvent.click(toggle);

    const save = await screen.findByRole('button', { name: 'Save' });
    await userEvent.click(save);
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument(),
    );

    const data = queryClient.getQueryData<{ settings: { key: string; value: unknown }[] }>(
      getAdminSettingsQueryKey(),
    );
    expect(data?.settings.find((s) => s.key === 'security.password_breach_check')?.value).toBe(
      false,
    );
  });

  it('requires a reason for requiresReason keys and writes it to the journal', async () => {
    asAdmin();
    renderPage();
    await findSetting('maintenance.enabled');

    await userEvent.click(screen.getByRole('switch', { name: 'maintenance.enabled' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Save' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Confirm the change')).toBeInTheDocument();
    // Turning maintenance ON is destructive: the warning and a danger Apply.
    expect(within(dialog).getByText(/puts the platform in maintenance mode/)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Apply' })).toHaveAttribute(
      'data-palette',
      'danger',
    );

    // Too short a reason is rejected before any request.
    await userEvent.type(within(dialog).getByPlaceholderText('Why is this change needed?'), 'no');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Apply' }));
    expect(
      await within(dialog).findByText('Enter a reason of at least 3 characters'),
    ).toBeInTheDocument();

    await userEvent.clear(within(dialog).getByPlaceholderText('Why is this change needed?'));
    await userEvent.type(
      within(dialog).getByPlaceholderText('Why is this change needed?'),
      'Datacenter maintenance window',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    const journal = (await (await fetch('/api/admin/audit?action=settings.update')).json()) as {
      entries: { targetId: string | null; reason: string | null }[];
    };
    const last = journal.entries[0];
    expect(last?.targetId).toBe('maintenance.enabled');
    expect(last?.reason).toBe('Datacenter maintenance window');
  });

  it('fails at once without a network, keeps the reason and can be closed (UL-843)', async () => {
    asAdmin();
    const user = userEvent.setup();
    renderPage();
    await findSetting('maintenance.enabled');
    await user.click(screen.getByRole('switch', { name: 'maintenance.enabled' }));
    await user.click(await screen.findByRole('button', { name: 'Save' }));
    const dialog = within(await screen.findByRole('dialog'));
    await user.type(dialog.getByRole('textbox'), 'typed reason');
    const network = goOffline(server);
    await user.click(dialog.getByRole('button', { name: 'Apply' }));

    expect(
      await dialog.findByText('Check your internet connection and try again.'),
    ).toBeInTheDocument();
    expect(dialog.getByRole('textbox')).toHaveValue('typed reason');
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(await network.comeBack()).toEqual([]);
  });

  it('takes the confirm window off the screen while the admin content is hidden', async () => {
    asAdmin();
    const page = (hidden: boolean) => (
      <AdminHiddenContext value={hidden}>
        <AdminSettingsPage />
      </AdminHiddenContext>
    );
    const { rerender } = renderPage(page(false));
    await findSetting('maintenance.enabled');
    await userEvent.click(screen.getByRole('switch', { name: 'maintenance.enabled' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Save' }));
    await userEvent.type(within(screen.getByRole('dialog')).getByRole('textbox'), 'typed');

    rerender(page(true));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    rerender(page(false));

    expect(within(screen.getByRole('dialog')).getByRole('textbox')).toHaveValue('typed');
  });

  it('shows the reason-only modal for a non-destructive change of a requiresReason key', async () => {
    asAdmin();
    renderPage();
    const key = await findSetting('maintenance.enabled');
    const row = key.closest('li') as HTMLElement;

    // First turn maintenance on (the destructive direction) so the next change reverts it.
    await userEvent.click(within(row).getByRole('switch', { name: 'maintenance.enabled' }));
    await userEvent.click(within(row).getByRole('button', { name: 'Save' }));
    let dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/puts the platform in maintenance mode/)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Apply' })).toHaveAttribute(
      'data-palette',
      'danger',
    );
    await userEvent.type(
      within(dialog).getByPlaceholderText('Why is this change needed?'),
      'Datacenter maintenance window',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    // Now turn it back off: a reason is still required, but there is no warning.
    const row2 = (await findSetting('maintenance.enabled')).closest('li') as HTMLElement;
    await userEvent.click(within(row2).getByRole('switch', { name: 'maintenance.enabled' }));
    await userEvent.click(within(row2).getByRole('button', { name: 'Save' }));

    dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByText(/maintenance mode/)).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Apply' })).toHaveAttribute(
      'data-palette',
      'primary',
    );
    await userEvent.type(
      within(dialog).getByPlaceholderText('Why is this change needed?'),
      'The window is over',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('shows a server validation error under the field', async () => {
    asAdmin();
    server.use(
      http.put('*/api/admin/settings/access.invite_ttl_hours', () =>
        HttpResponse.json(
          {
            statusCode: 400,
            code: 'settings.invalid_value',
            message: 'The value does not fit this setting',
          },
          { status: 400 },
        ),
      ),
    );
    renderPage();
    await findSetting('access.invite_ttl_hours');

    const input = screen.getByLabelText('access.invite_ttl_hours');
    await userEvent.clear(input);
    await userEvent.type(input, '48');
    await userEvent.click(await screen.findByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Check the value of this setting.')).toBeInTheDocument();
  });

  it('shows an alert and refetches when the key is locked by env', async () => {
    asAdmin();
    server.use(
      http.put('*/api/admin/settings/product.name', () =>
        HttpResponse.json(
          {
            statusCode: 409,
            code: 'settings.locked_by_env',
            message: 'Locked by the environment',
          },
          { status: 409 },
        ),
      ),
    );
    renderPage();
    await findSetting('product.name');

    const input = screen.getByLabelText('product.name');
    await userEvent.clear(input);
    await userEvent.type(input, 'Renamed product');
    await userEvent.click(await screen.findByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText(
        'This setting is set in the server environment and cannot be changed here.',
      ),
    ).toBeInTheDocument();
  });

  it('shows category names and descriptions from the dictionary, not the api', async () => {
    asAdmin();
    renderPage(<AdminSettingsPage />, { locale: 'ru' });
    await findSetting('access.registration_mode');
    expect(screen.getByRole('heading', { name: 'Регистрация' })).toBeInTheDocument();
    expect(
      screen.getByText('Кто может создать аккаунт: любой, только по приглашению или никто.'),
    ).toBeInTheDocument();
  });

  it('rejects broken JSON on the client — no request is sent', async () => {
    asAdmin();
    renderPage();
    await findSetting('ai.shared_limits');

    const editor = screen.getByLabelText('ai.shared_limits');
    await userEvent.clear(editor);
    await userEvent.click(editor);
    await userEvent.paste('{not json');
    await userEvent.click(await screen.findByRole('button', { name: 'Save' }));
    expect(await screen.findByText('The text is not valid JSON')).toBeInTheDocument();
    // The draft stays dirty: Save is still shown.
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
  });

  it('saves a JSON object value', async () => {
    asAdmin();
    const { queryClient } = renderPage();
    await findSetting('ai.shared_limits');

    const editor = screen.getByLabelText('ai.shared_limits');
    await userEvent.clear(editor);
    await userEvent.click(editor);
    await userEvent.paste('{"rpm": 30, "rpd": 2000, "backgroundShare": 0.5}');
    await userEvent.click(await screen.findByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument(),
    );

    const data = queryClient.getQueryData<{ settings: { key: string; value: unknown }[] }>(
      getAdminSettingsQueryKey(),
    );
    expect(data?.settings.find((s) => s.key === 'ai.shared_limits')?.value).toEqual({
      rpm: 30,
      rpd: 2000,
      backgroundShare: 0.5,
    });
  });
});

describe('AdminSettingsPage when a later read fails (UL-845)', () => {
  it.each([
    [503, true],
    [403, false],
  ])('keeps the editors after a %i only if access is not lost', async (status, kept) => {
    asAdmin();
    const { queryClient } = renderPage();
    await findSetting('security.password_breach_check');
    const toggle = screen.getByRole('switch', { name: 'security.password_breach_check' });

    server.use(
      http.get('*/api/admin/settings', () =>
        HttpResponse.json({ statusCode: status, message: 'no' }, { status }),
      ),
    );
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: getAdminSettingsQueryKey() });
      // The screen follows the answer by a timer tick.
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    if (kept) {
      expect(toggle).toBeInTheDocument();
    } else {
      await waitFor(() => {
        expect(toggle).not.toBeInTheDocument();
      });
    }
  });
});

describe('AdminSettingsPage after a refusal (UL-845)', () => {
  it('stays closed through a 5xx until a read succeeds', async () => {
    let status = 200;
    asAdmin();
    const { queryClient } = renderPage();
    await findSetting('security.password_breach_check');
    const readAs = async (next: number) => {
      status = next;
      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: getAdminSettingsQueryKey() });
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
    };
    server.use(
      http.get('*/api/admin/settings', () =>
        status === 200
          ? undefined
          : HttpResponse.json({ statusCode: status, message: 'no' }, { status }),
      ),
    );
    const toggle = () => screen.queryByRole('switch', { name: 'security.password_breach_check' });

    await readAs(403);
    expect(toggle()).not.toBeInTheDocument();
    await readAs(500);
    expect(toggle()).not.toBeInTheDocument();
    await readAs(200);
    expect(toggle()).toBeInTheDocument();
  });
});

describe('AdminSettingsPage when a read starts as the refusal arrives (UL-845)', () => {
  it.each([
    [0, 'cancel'],
    [1, 'cancel'],
    [0, 'unmount'],
    [1, 'unmount'],
  ])('keeps the values out, %i ticks later, ended by %s', async (gap, by) => {
    let status = 200;
    let hold = false;
    asAdmin();
    const page = renderPage();
    const { queryClient } = page;
    const queryKey = getAdminSettingsQueryKey();
    await findSetting('security.password_breach_check');
    server.use(
      http.get('*/api/admin/settings', async () => {
        if (hold) await new Promise(() => undefined);
        return status === 200
          ? undefined
          : HttpResponse.json({ statusCode: status, message: 'no' }, { status });
      }),
    );
    const wait = (ms: number) => act(() => new Promise<void>((done) => setTimeout(done, ms)));
    const state = () => queryClient.getQueryCache().find({ queryKey })!.state;

    const saved = queryClient.getQueryData(queryKey);
    status = 404;
    await act(async () => {
      void queryClient.invalidateQueries({ queryKey });
      while (state().status !== 'error') await new Promise((done) => setTimeout(done, 0));
      for (let i = 0; i < gap; i += 1) await new Promise((done) => setTimeout(done, 0));
      hold = true;
      void queryClient.refetchQueries({ queryKey });
    });
    await wait(40);
    if (by === 'cancel') await act(() => queryClient.cancelQueries({ queryKey }));
    else page.unmount();
    await wait(20);
    expect(state().data).toBeUndefined();

    hold = false;
    status = 500;
    await act(() => queryClient.refetchQueries({ queryKey, type: 'all' }));
    await wait(40);
    expect(state().data).toBeUndefined();
    expect(screen.queryByText('security.password_breach_check')).not.toBeInTheDocument();

    // A save answered late writes the values, also when the page is already left.
    act(() => {
      queryClient.setQueryData(queryKey, saved);
    });
    await wait(20);
    expect(state().data).toBeUndefined();
  });
});
