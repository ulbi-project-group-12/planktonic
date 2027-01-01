import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { describe, expect, it } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { createQueryClient } from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
import { TaskDecisions } from './task-decisions';

const url = '/api/workspaces/team/projects/WEB/tasks/WEB-1/decisions';
const ID = '0198e99f-5b4d-7b3f-b58f-0e675c876ec1';
const failure = (status: number) =>
  HttpResponse.json({ statusCode: status, message: 'no' }, { status });

const open = () =>
  renderWithApi(<TaskDecisions workspaceSlug="team" projectKey="WEB" taskKey="WEB-1" />, {
    locale: 'en',
  });

describe('the decisions of a task card (UL-380)', () => {
  it('links each decision to its place in the log and marks a replaced one', async () => {
    server.use(
      http.get(url, () =>
        HttpResponse.json([{ id: ID, title: 'Use PostgreSQL', status: 'SUPERSEDED' }]),
      ),
    );
    open();

    expect(await screen.findByRole('link', { name: 'Use PostgreSQL' })).toHaveAttribute(
      'href',
      `/workspaces/team/projects/WEB/decisions#decision-${ID}`,
    );
    expect(screen.getByText('Replaced')).toBeInTheDocument();
  });

  it('says that nothing is linked', async () => {
    server.use(http.get(url, () => HttpResponse.json([])));
    open();

    expect(await screen.findByText('No decisions are linked to this task.')).toBeInTheDocument();
  });

  it.each([403, 404])('shows no block at all on %i', async (status) => {
    server.use(http.get(url, () => failure(status)));
    const { container } = open();

    await screen.findByRole('status').catch(() => undefined);
    await expect.poll(() => container.textContent).toBe('');
  });

  it('says that the list was not refreshed, and reads it again on Retry', async () => {
    const list = [{ id: ID, title: 'Use PostgreSQL', status: 'ACCEPTED' }];
    server.use(http.get(url, () => HttpResponse.json(list)));
    const queryClient = createQueryClient({ retry: false });
    renderWithApi(<TaskDecisions workspaceSlug="team" projectKey="WEB" taskKey="WEB-1" />, {
      locale: 'en',
      queryClient,
    });
    await screen.findByRole('link', { name: 'Use PostgreSQL' });
    server.use(http.get(url, () => failure(500), { once: true }));

    await act(() => queryClient.refetchQueries());

    expect(await screen.findByText('Couldn’t refresh the decisions.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Use PostgreSQL' })).toBeInTheDocument();
    screen.getByRole('button', { name: 'Retry' }).focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => {
      expect(screen.queryByText('Couldn’t refresh the decisions.')).not.toBeInTheDocument();
    });
    expect(screen.getByRole('heading', { name: 'Decisions' })).toHaveFocus();
  });

  it('offers to try again after a fault', async () => {
    server.use(
      http.get(url, () => failure(500), { once: true }),
      http.get(url, () => HttpResponse.json([])),
    );
    open();

    await userEvent.click(await screen.findByRole('button', { name: /Try again|Retry/ }));

    expect(await screen.findByText('No decisions are linked to this task.')).toBeInTheDocument();
  });
});
