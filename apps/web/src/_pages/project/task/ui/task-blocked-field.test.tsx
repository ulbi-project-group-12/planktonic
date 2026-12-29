import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { sessionStore } from '@/shared/api';
import { goOffline, renderWithApi } from '@/shared/lib/testing';
import { TaskView } from './task-view';

const SLUG = 'task-blocked';
const KEY = 'WEB';
const URL = `/api/workspaces/${SLUG}/projects/${KEY}/tasks/WEB-12`;

const taskBody = {
  id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
  key: 'WEB-12',
  number: 12,
  title: 'Plan the release',
  description: '',
  status: 'TODO',
  column: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ea1', name: 'To do', category: 'TODO' },
  author: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2', name: 'Ann' },
  assignee: null,
  version: 4,
  createdAt: '2026-11-30T14:05:00.000Z',
  priority: 'MEDIUM',
  dueAt: null,
  blockedReason: null as string | null,
  sourceMessage: null,
};

/** The task api of the card: a PATCH saves the reason, unless `fail` answers for it. */
function useTaskApi(initial: string | null = null, fail?: () => Response) {
  const patches: Record<string, unknown>[] = [];
  let stored = { ...taskBody, blockedReason: initial };
  server.use(
    http.get(URL, () => HttpResponse.json(stored)),
    http.get(`${URL}/events`, () => HttpResponse.json({ events: [], nextCursor: null })),
    http.get(`/api/workspaces/${SLUG}/projects/${KEY}/columns`, () =>
      HttpResponse.json([taskBody.column]),
    ),
    http.patch(URL, async ({ request }) => {
      const patch = (await request.json()) as { blockedReason: string | null };
      patches.push(patch);
      if (fail) return fail();
      stored = { ...stored, blockedReason: patch.blockedReason, version: stored.version + 1 };
      return HttpResponse.json(stored);
    }),
  );
  return patches;
}

const view = <TaskView workspaceSlug={SLUG} projectKey={KEY} taskKey="WEB-12" />;

const openDialog = async (name = 'Mark as blocked') => {
  await userEvent.click(await screen.findByRole('button', { name }));
  return screen.getByRole('textbox', { name: /What is it waiting for/ });
};

describe('blocking a task in the card (UL-304)', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
  });

  it('blocks through the dialog with one trimmed request, even on a double click', async () => {
    const patches = useTaskApi();
    renderWithApi(view);

    const field = await openDialog();
    expect(field).toHaveFocus();
    await userEvent.type(field, '  Waiting for the API ');
    await userEvent.dblClick(screen.getByRole('button', { name: 'Block' }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Unblock' })).toBeEnabled();
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText('Waiting for the API')).toBeInTheDocument();
    expect(patches).toEqual([{ version: 4, blockedReason: 'Waiting for the API' }]);
    // The opening button is gone: the focus is on the block, not on a button.
    await waitFor(() => {
      expect(screen.getByRole('group', { name: 'Blocking' })).toHaveFocus();
    });
  });

  it('refuses an empty and a too long reason', async () => {
    const patches = useTaskApi();
    renderWithApi(view);

    const field = await openDialog();
    await userEvent.type(field, '   ');
    await userEvent.click(screen.getByRole('button', { name: 'Block' }));
    expect(screen.getByText('Say what the task is waiting for')).toBeInTheDocument();

    fireEvent.change(field, { target: { value: 'a'.repeat(501) } });
    await userEvent.click(screen.getByRole('button', { name: 'Block' }));
    expect(screen.getByText('The reason must be 500 characters or fewer')).toBeInTheDocument();
    expect(screen.getByText('501 of 500 characters')).toBeInTheDocument();
    expect(patches).toEqual([]);
  });

  it('returns the focus to the opening button after Cancel', async () => {
    useTaskApi();
    renderWithApi(view);

    await openDialog();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Mark as blocked' })).toHaveFocus();
    });
  });

  it('edits the reason and unblocks with null, without moving the focus to a button', async () => {
    const patches = useTaskApi('Waiting for the API');
    renderWithApi(view);

    const field = await openDialog('Edit reason');
    expect(field).toHaveValue('Waiting for the API');
    await userEvent.clear(field);
    await userEvent.type(field, 'Waiting for the design');
    expect(screen.getByRole('dialog', { name: 'Edit reason' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Unblock' })).toBeEnabled();
    });

    await userEvent.click(screen.getByRole('button', { name: 'Unblock' }));
    expect(await screen.findByRole('button', { name: 'Mark as blocked' })).not.toHaveFocus();
    expect(screen.getByRole('group', { name: 'Blocking' })).toHaveFocus();
    await waitFor(() => {
      expect(patches).toEqual([
        { version: 4, blockedReason: 'Waiting for the design' },
        { version: 5, blockedReason: null },
      ]);
    });
  });

  it('keeps the typed reason for Retry after a failure', async () => {
    const patches = useTaskApi(null, () => HttpResponse.error());
    renderWithApi(view);

    await userEvent.type(await openDialog(), 'Waiting for the API');
    await userEvent.click(screen.getByRole('button', { name: 'Block' }));

    expect(await screen.findByText("Couldn't save the blocked reason")).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(await openDialog()).toHaveValue('Waiting for the API');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(patches).toHaveLength(2);
    });
    expect(patches[1]).toEqual({ version: 4, blockedReason: 'Waiting for the API' });
  });

  it('fails at once without a network, keeps the reason and sends it only on Retry (UL-843)', async () => {
    const patches = useTaskApi();
    renderWithApi(view);
    await userEvent.type(await openDialog(), 'Waiting for the API');
    const network = goOffline(server);
    await userEvent.click(screen.getByRole('button', { name: 'Block' }));

    expect(await screen.findByText("Couldn't save the blocked reason")).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(await network.comeBack()).toEqual([]);
    expect(await openDialog()).toHaveValue('Waiting for the API');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(patches).toEqual([{ version: 4, blockedReason: 'Waiting for the API' }]);
    });
  });

  it('counts characters like the contract: an emoji is one (UL-304)', async () => {
    const patches = useTaskApi();
    renderWithApi(view);

    const field = await openDialog();
    fireEvent.change(field, { target: { value: '🚀'.repeat(300) } });
    expect(screen.getByText('300 of 500 characters')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Block' }));
    await waitFor(() => {
      expect(patches).toHaveLength(1);
    });
  });

  it('sends the card’s own text again while an earlier save is unanswered', async () => {
    const patches: unknown[] = [];
    let lost = false;
    useTaskApi('Old');
    server.use(
      http.get(URL, () =>
        lost ? HttpResponse.error() : HttpResponse.json({ ...taskBody, blockedReason: 'Old' }),
      ),
      http.patch(URL, async ({ request }) => {
        patches.push(await request.json());
        lost = true;
        return HttpResponse.error();
      }),
    );
    renderWithApi(view);

    const field = await openDialog('Edit reason');
    await userEvent.clear(field);
    await userEvent.type(field, 'New');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText("Couldn't save the blocked reason");

    const again = await openDialog('Edit reason');
    expect(again).toHaveValue('New');
    await userEvent.clear(again);
    await userEvent.type(again, 'Old');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(patches).toEqual([
        { version: 4, blockedReason: 'New' },
        { version: 4, blockedReason: 'Old' },
      ]);
    });
  });

  it('offers no editing while an older api does not tell the reason', async () => {
    const older: Partial<typeof taskBody> = { ...taskBody };
    delete older.blockedReason;
    useTaskApi();
    server.use(http.get(URL, () => HttpResponse.json(older)));
    renderWithApi(view);

    expect(await screen.findByRole('group', { name: 'Blocking' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark as blocked' })).not.toBeInTheDocument();
  });

  // jsdom lays nothing out: the classes are the contract here, the e2e measures the page.
  it('keeps one height for the block, blocked or not', async () => {
    useTaskApi();
    renderWithApi(view);
    const slot = () => screen.getByRole('group', { name: 'Blocking' }).firstElementChild;

    await screen.findByRole('button', { name: 'Mark as blocked' });
    expect(slot()).toHaveClass('h-28', 'sm:h-20');

    await userEvent.type(await openDialog(), 'Waiting for the API');
    await userEvent.click(screen.getByRole('button', { name: 'Block' }));
    await screen.findByRole('button', { name: 'Unblock' });
    expect(slot()).toHaveClass('h-28', 'sm:h-20');
  });
});
