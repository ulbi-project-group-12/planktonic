import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { ForwardMessageDialog } from './forward-message-dialog';
import { holdAnswer, leaveFromAnotherTab, startTestSession } from '@/shared/lib/testing';
import { toast } from '@/shared/ui/toast';
vi.mock('@/shared/ui/toast', () => ({ toast: vi.fn() }));

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

const SLUG = 'team';
const SOURCE = '019a8f00-0000-7000-8000-000000000001';
const GENERAL = '019a8f00-0000-7000-8000-000000000002';
const SECRET = '019a8f00-0000-7000-8000-000000000003';
const DM = '019a8f00-0000-7000-8000-000000000004';
const MESSAGE = { id: '019a8f00-0000-7000-8000-000000000010', body: 'Ship on Friday' };

function useApi() {
  const posted: unknown[] = [];
  server.use(
    http.get(`*/api/workspaces/${SLUG}/projects`, () =>
      HttpResponse.json([
        { id: 'p1', key: 'WEB', name: 'Website', description: '', canCreateChannel: true },
      ]),
    ),
    http.get(`*/api/workspaces/${SLUG}/projects/WEB/channels`, () =>
      HttpResponse.json([
        { id: SOURCE, name: 'source', description: '', type: 'PRIVATE', archivedAt: null },
        { id: GENERAL, name: 'general', description: '', type: 'PUBLIC', archivedAt: null },
        { id: SECRET, name: 'secret', description: '', type: 'PRIVATE', archivedAt: null },
      ]),
    ),
    http.get(`*/api/workspaces/${SLUG}/direct-messages`, () =>
      HttpResponse.json([
        {
          channelId: DM,
          peer: { userId: '019a8f00-0000-7000-8000-000000000020', name: 'Bob', active: true },
        },
      ]),
    ),
    http.get(`*/api/workspaces/${SLUG}/group-conversations`, () => HttpResponse.json([])),
    http.post(`*/api/channels/${SOURCE}/messages/${MESSAGE.id}/forward`, async ({ request }) => {
      const body = (await request.json()) as { targetChannelId: string; note: string };
      posted.push(body);
      return HttpResponse.json(
        {
          id: '019a8f00-0000-7000-8000-000000000030',
          seq: '1',
          channelId: body.targetChannelId,
          authorId: '019a8f00-0000-7000-8000-000000000021',
          clientMsgId: '019a8f00-0000-7000-8000-000000000031',
          body: body.note,
          createdAt: '2026-12-10T10:00:00.000Z',
          version: 1,
          editedAt: null,
          deletedAt: null,
          deletedByModerator: false,
        },
        { status: 201 },
      );
    }),
  );
  return posted;
}

describe('ForwardMessageDialog (UL-200)', () => {
  it('offers closed targets only for a private source and sends the note', async () => {
    const posted = useApi();
    const onClose = vi.fn();
    renderWithApi(
      <ForwardMessageDialog
        workspaceSlug={SLUG}
        source={{ channelId: SOURCE, type: 'PRIVATE', projectKey: 'WEB' }}
        message={MESSAGE}
        isShown
        onClose={onClose}
      />,
    );
    const user = userEvent.setup();

    expect(screen.getByText('Ship on Friday')).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Send to' }));
    expect(await screen.findByRole('option', { name: '# secret' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Bob' })).toBeInTheDocument();
    // Neither the source itself nor a public channel is offered.
    expect(screen.queryByRole('option', { name: '# general' })).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: '# source' })).not.toBeInTheDocument();
    expect(screen.getByText(/Public channels are not offered/)).toBeInTheDocument();

    await user.click(screen.getByRole('option', { name: '# secret' }));
    await user.type(screen.getByPlaceholderText('Add a note (optional)'), 'FYI');
    await user.click(screen.getByRole('button', { name: 'Forward' }));

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledOnce();
    });
    expect(posted).toEqual([expect.objectContaining({ targetChannelId: SECRET, note: 'FYI' })]);
  });
});

describe('an answer after the session ended', () => {
  it.each([
    ['before anyone signs in', false],
    ['after somebody else signed in', true],
  ])('raises no toast %s', async (_name, nextUserSignsIn) => {
    startTestSession();
    useApi();
    const held = holdAnswer(() =>
      HttpResponse.json({ channelId: SECRET, id: MESSAGE.id }, { status: 201 }),
    );
    server.use(http.post(`*/api/channels/${SOURCE}/messages/${MESSAGE.id}/forward`, held.handler));
    const { queryClient } = renderWithApi(
      <ForwardMessageDialog
        workspaceSlug={SLUG}
        source={{ channelId: SOURCE, type: 'PRIVATE', projectKey: 'WEB' }}
        message={MESSAGE}
        isShown
        onClose={vi.fn()}
      />,
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Send to' }));
    await user.click(await screen.findByRole('option', { name: '# secret' }));
    await user.click(screen.getByRole('button', { name: 'Forward' }));
    await held.asked;

    await leaveFromAnotherTab({ nextUserSignsIn });
    held.answer();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });

    expect(toast).not.toHaveBeenCalled();
  });
});
