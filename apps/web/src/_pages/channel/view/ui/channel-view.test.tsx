import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { sessionStore } from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
import { ChannelView } from './channel-view';

const SLUG = 'chan-view';
const KEY = 'WEB';
const CHANNEL_ID = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f';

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

const view = (channelId = CHANNEL_ID) => <ChannelView workspaceSlug={SLUG} channelId={channelId} />;

describe('ChannelView', () => {
  beforeEach(async () => {
    sessionStore.setState({ accessToken: undefined });
    await postWorkspace({ name: 'Alpha Team', slug: SLUG });
    await postProject({ name: 'Веб приложение', key: KEY });
  });

  it('shows a skeleton while the channel loads', () => {
    server.use(
      http.get(`*/api/workspaces/${SLUG}/channels/${CHANNEL_ID}`, async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return HttpResponse.json({
          id: CHANNEL_ID,
          name: 'общий',
          description: '',
          type: 'PUBLIC',
        });
      }),
    );
    renderWithApi(view());
    expect(screen.getByRole('status', { name: 'Загружаем канал' })).toBeInTheDocument();
  });

  it('shows the channel name, workspace caption and description', async () => {
    const channel = await postChannel({ name: 'общий', description: 'Общие обсуждения' });
    renderWithApi(view(channel.id));

    expect(await screen.findByRole('heading', { name: 'общий' })).toBeInTheDocument();
    expect(screen.getByText('В пространстве Alpha Team')).toBeInTheDocument();
    expect(screen.getByText('Общие обсуждения')).toBeInTheDocument();
  });

  it('answers "not found or no access" for a channel the api does not know', async () => {
    renderWithApi(view());

    expect(
      await screen.findByRole('heading', { name: 'Канал не найден или нет доступа' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'К пространству' })).toHaveAttribute(
      'href',
      `/workspaces/${SLUG}`,
    );
    expect(screen.queryByRole('button', { name: 'Повторить' })).not.toBeInTheDocument();
  });

  it('offers a retry on a server error and shows the channel after it', async () => {
    // Channel names are unique per workspace; each test seeds its own.
    const channel = await postChannel({ name: 'повторы' });
    server.use(
      http.get(`*/api/workspaces/${SLUG}/channels/${channel.id}`, () =>
        HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(view(channel.id));

    expect(
      await screen.findByRole('heading', { name: 'Не удалось загрузить канал' }),
    ).toBeInTheDocument();

    server.resetHandlers();
    await user.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByRole('heading', { name: 'повторы' })).toBeInTheDocument();
  });
});
