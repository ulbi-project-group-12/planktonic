import { screen } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { sessionStore } from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
import { ProjectDecisions } from './project-decisions';

const SLUG = 'team';
const KEY = 'WEB';
const url = `/api/workspaces/${SLUG}/projects/${KEY}/decisions`;
const CHANNEL_ID = '0198e99f-5b4d-7b3f-b58f-0e675c876ec3';
const MESSAGE_ID = '0198e99f-5b4d-7b3f-b58f-0e675c876ec4';

const decision = (overrides: Record<string, unknown> = {}) => ({
  id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
  projectKey: KEY,
  title: 'Use PostgreSQL',
  body: 'Transactions and JSONB.',
  status: 'ACCEPTED',
  author: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2', name: 'Ann' },
  createdAt: '2026-12-10T09:00:00.000Z',
  sourceMessage: {
    messageId: MESSAGE_ID,
    channelId: CHANNEL_ID,
    deleted: false,
    channelReadable: true,
  },
  ...overrides,
});

describe('ProjectDecisions', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
  });

  it('shows title, description, author, date and the link to the source message', async () => {
    server.use(http.get(url, () => HttpResponse.json([decision()])));
    renderWithApi(<ProjectDecisions workspaceSlug={SLUG} projectKey={KEY} />, { locale: 'en' });

    expect(await screen.findByRole('heading', { name: 'Use PostgreSQL' })).toBeInTheDocument();
    expect(screen.getByText('Transactions and JSONB.')).toBeInTheDocument();
    expect(screen.getByText(/^Ann · /)).toHaveTextContent(/2026/);
    expect(screen.getByRole('link', { name: 'Open the discussion' })).toHaveAttribute(
      'href',
      `/workspaces/${SLUG}/channels/${CHANNEL_ID}?message=${MESSAGE_ID}`,
    );
  });

  it('offers no link to a channel the reader cannot read', async () => {
    server.use(
      http.get(url, () =>
        HttpResponse.json([
          decision({
            sourceMessage: {
              messageId: MESSAGE_ID,
              channelId: CHANNEL_ID,
              deleted: false,
              channelReadable: false,
            },
          }),
        ]),
      ),
    );
    renderWithApi(<ProjectDecisions workspaceSlug={SLUG} projectKey={KEY} />, { locale: 'en' });

    expect(
      await screen.findByText('The discussion is in a channel you can’t read'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Open the discussion/ })).not.toBeInTheDocument();
  });

  it('shows an empty state', async () => {
    server.use(http.get(url, () => HttpResponse.json([])));
    renderWithApi(<ProjectDecisions workspaceSlug={SLUG} projectKey={KEY} />, { locale: 'en' });

    expect(await screen.findByText(/No decisions yet/)).toBeInTheDocument();
  });

  it('tells a reader outside the project that the decisions are not theirs to see', async () => {
    server.use(
      http.get(url, () =>
        HttpResponse.json(
          {
            statusCode: 403,
            code: 'decision.read_forbidden',
            message: 'Decision read forbidden',
            error: 'Forbidden',
          },
          { status: 403 },
        ),
      ),
    );
    renderWithApi(<ProjectDecisions workspaceSlug={SLUG} projectKey={KEY} />, { locale: 'en' });

    expect(
      await screen.findByRole('heading', { name: 'You can’t see the decisions of this project' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to project' })).toBeInTheDocument();
  });
});
