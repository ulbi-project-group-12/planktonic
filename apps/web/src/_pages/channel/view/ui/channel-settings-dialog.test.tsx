import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { sessionStore } from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
import { ChannelSettingsDialog } from './channel-settings-dialog';

const SLUG = 'chan-settings';
const KEY = 'WEB';

function postWorkspace(body: unknown): Promise<Response> {
  return fetch('http://api.example.invalid/api/workspaces', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function postProject(body: Record<string, unknown>): Promise<Response> {
  return fetch(`http://api.example.invalid/api/workspaces/${SLUG}/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function postChannel(body: Record<string, unknown>): Promise<{ id: string }> {
  const response = await fetch(
    `http://api.example.invalid/api/workspaces/${SLUG}/projects/${KEY}/channels`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
  if (!response.ok) {
    throw new Error(`postChannel failed: ${String(response.status)} ${await response.text()}`);
  }
  return (await response.json()) as { id: string };
}

describe('ChannelSettingsDialog', () => {
  beforeEach(async () => {
    sessionStore.setState({ accessToken: undefined });
    await postWorkspace({ name: 'Settings Team', slug: SLUG });
    await postProject({ name: 'Веб приложение', key: KEY });
  });

  it('opens with current values and refuses an empty name', async () => {
    const channel = await postChannel({ name: 'общий', description: 'Описание' });
    const user = userEvent.setup();
    renderWithApi(
      <ChannelSettingsDialog
        workspaceSlug={SLUG}
        channelId={channel.id}
        initialValues={{ name: 'общий', description: 'Описание' }}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Настройки' }));
    expect(await screen.findByRole('dialog', { name: 'Настройки канала' })).toBeInTheDocument();

    const nameInput = screen.getByRole('textbox', { name: /Название/i });
    expect(nameInput).toHaveValue('общий');
    expect(screen.getByRole('textbox', { name: /Описание/i })).toHaveValue('Описание');

    await user.clear(nameInput);
    await user.click(screen.getByRole('button', { name: 'Сохранить' }));

    expect(await screen.findByText('Введите название канала')).toBeInTheDocument();
  });

  it('submits a PATCH and closes the dialog on success', async () => {
    const channel = await postChannel({ name: 'patch-me' });
    const user = userEvent.setup();
    renderWithApi(
      <ChannelSettingsDialog
        workspaceSlug={SLUG}
        channelId={channel.id}
        initialValues={{ name: 'patch-me', description: '' }}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Настройки' }));
    const nameInput = await screen.findByRole('textbox', { name: /Название/i });

    await user.clear(nameInput);
    await user.type(nameInput, 'новое-название');
    await user.click(screen.getByRole('button', { name: 'Сохранить' }));

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('shows a 409 conflict next to the name field', async () => {
    await postChannel({ name: 'занято' });
    const channel = await postChannel({ name: 'другой' });
    const user = userEvent.setup();
    renderWithApi(
      <ChannelSettingsDialog
        workspaceSlug={SLUG}
        channelId={channel.id}
        initialValues={{ name: 'другой', description: '' }}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Настройки' }));
    const nameInput = await screen.findByRole('textbox', { name: /Название/i });

    await user.clear(nameInput);
    await user.type(nameInput, 'занято');
    await user.click(screen.getByRole('button', { name: 'Сохранить' }));

    expect(
      await screen.findByText('Это название уже занято — придумайте другое'),
    ).toBeInTheDocument();
  });

  it('archives the channel after confirmation', async () => {
    const channel = await postChannel({ name: 'archive-me' });
    const user = userEvent.setup();
    let archivedBody: unknown;
    server.use(
      http.patch(`*/api/workspaces/${SLUG}/channels/${channel.id}`, async ({ request }) => {
        archivedBody = await request.json();
        return HttpResponse.json({
          id: channel.id,
          name: 'archive-me',
          description: '',
          type: 'PUBLIC',
          archivedAt: '2026-11-30T12:00:00.000Z',
        });
      }),
    );
    renderWithApi(
      <ChannelSettingsDialog
        workspaceSlug={SLUG}
        channelId={channel.id}
        initialValues={{ name: 'archive-me', description: '' }}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Настройки' }));
    await screen.findByRole('dialog', { name: 'Настройки канала' });

    await user.click(screen.getByRole('button', { name: 'Архивировать канал' }));
    expect(await screen.findByText('Архивировать канал?')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Архивировать' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(archivedBody).toEqual({ archived: true });
  });

  it('keeps the saved values when reopened after a successful patch', async () => {
    const channel = await postChannel({ name: 'first' });
    const user = userEvent.setup();
    let patchBody: unknown;
    server.use(
      http.patch(`*/api/workspaces/${SLUG}/channels/${channel.id}`, async ({ request }) => {
        patchBody = await request.json();
        const body = patchBody as { name?: string; description?: string };
        return HttpResponse.json({
          id: channel.id,
          name: body.name ?? 'first',
          description: body.description ?? '',
          type: 'PUBLIC',
          archivedAt: null,
        });
      }),
    );

    const { rerender } = renderWithApi(
      <ChannelSettingsDialog
        workspaceSlug={SLUG}
        channelId={channel.id}
        initialValues={{ name: 'first', description: '' }}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Настройки' }));
    const nameInput = await screen.findByRole('textbox', { name: /Название/i });
    await user.clear(nameInput);
    await user.type(nameInput, 'second');
    await user.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(patchBody).toEqual({ name: 'second', description: '' });

    rerender(
      <ChannelSettingsDialog
        workspaceSlug={SLUG}
        channelId={channel.id}
        initialValues={{ name: 'second', description: '' }}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Настройки' }));
    const reopenedName = await screen.findByRole('textbox', { name: /Название/i });
    expect(reopenedName).toHaveValue('second');

    const descriptionInput = screen.getByRole('textbox', { name: /Описание/i });
    await user.type(descriptionInput, 'описание');
    await user.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(patchBody).toEqual({ name: 'second', description: 'описание' });
  });

  it('shows a forbidden banner and stops editing when the server answers 403', async () => {
    const channel = await postChannel({ name: 'forbidden' });
    const user = userEvent.setup();
    server.use(
      http.patch(`*/api/workspaces/${SLUG}/channels/${channel.id}`, () =>
        HttpResponse.json(
          { statusCode: 403, message: 'Channel update forbidden', error: 'Forbidden' },
          { status: 403 },
        ),
      ),
    );
    renderWithApi(
      <ChannelSettingsDialog
        workspaceSlug={SLUG}
        channelId={channel.id}
        initialValues={{ name: 'forbidden', description: '' }}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Настройки' }));
    await user.click(screen.getByRole('button', { name: 'Сохранить' }));

    expect(await screen.findByText('Нет права изменять канал')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: /Название/i })).toBeInTheDocument();
  });
});
