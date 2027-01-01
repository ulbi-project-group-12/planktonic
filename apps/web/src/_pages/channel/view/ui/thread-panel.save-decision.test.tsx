import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { projectKeys } from '@/entities/project';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi, startTestSession } from '@/shared/lib/testing';
import { Toaster } from '@/shared/ui/toast';
import { threadQueryKey } from '../model/thread';
import { ThreadPanel } from './thread-panel';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
// jsdom has no layout to scroll.
HTMLElement.prototype.scrollIntoView = vi.fn();

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const ROOT = '00000000-0000-7000-8000-000000000003';
const ACTION = 'Save as decision';

const root = {
  id: ROOT,
  seq: '1',
  channelId: CHANNEL,
  authorId: '00000000-0000-7000-8000-000000000004',
  clientMsgId: '019a8f00-0000-7000-8000-000000000005',
  body: 'We take PostgreSQL',
  createdAt: '2026-12-10T10:00:00.000Z',
  version: 1,
  editedAt: null,
  deletedAt: null as string | null,
  deletedByModerator: false,
};
const DELETED = { ...root, body: '', deletedAt: '2026-12-10T11:00:00.000Z' };

function renderPanel({
  projectKey = 'WEB',
  canCreateChannel = true,
  isArchived = false,
  thread = root,
}: {
  projectKey?: string | null;
  canCreateChannel?: boolean;
  isArchived?: boolean;
  thread?: typeof root;
} = {}) {
  let answer: () => Response = () =>
    HttpResponse.json({ root: thread, replies: [], hasMore: false });
  const saved = vi.fn();
  server.use(
    http.get('*/api/channels/:channelId/messages/:rootId/replies', () => answer()),
    http.post('*/api/workspaces/team/projects/WEB/decisions', async ({ request }) => {
      saved(await request.json());
      return HttpResponse.json({ id: 'decision' }, { status: 201 });
    }),
  );
  const { queryClient } = renderWithApi(
    <>
      <ThreadPanel
        workspaceSlug="team"
        channelId={CHANNEL}
        rootId={ROOT}
        isArchived={isArchived}
        canModerate={false}
        projectKey={projectKey}
        isPrivate
      />
      <Toaster />
    </>,
  );
  // What the sidebar has loaded.
  act(() => {
    queryClient.setQueryData(projectKeys.list('team'), [
      { id: 'p1', key: 'WEB', name: 'Website', description: '', canCreateChannel },
    ]);
  });
  const readAgain = async (next: () => Response) => {
    answer = next;
    await act(() => queryClient.refetchQueries({ queryKey: threadQueryKey(CHANNEL, ROOT) }));
  };
  return { saved, readAgain };
}

const button = () => screen.queryByRole('button', { name: ACTION });
const openWindow = async () => {
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: ACTION }));
  return { user, title: await screen.findByLabelText(/^Decision/) };
};

beforeEach(() => {
  startTestSession();
});

describe('ThreadPanel: "Save as decision" (UL-378)', () => {
  it('saves the whole thread and gives the focus back to the panel', async () => {
    const { saved } = renderPanel();
    const { user, title } = await openWindow();
    expect(title).toHaveValue('We take PostgreSQL');
    expect(screen.getByLabelText(/^Context and reasons/)).toHaveAccessibleDescription(
      /everyone in project Website will see this text/,
    );
    await user.click(screen.getByRole('button', { name: 'Save decision' }));

    expect(await screen.findByText('Decision saved')).toBeInTheDocument();
    expect(saved.mock.calls).toEqual([
      [
        {
          title: 'We take PostgreSQL',
          body: 'We take PostgreSQL',
          sourceThreadRootId: ROOT,
          clientRequestId: expect.any(String) as string,
        },
      ],
    ]);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('complementary', { name: 'Thread' })).toHaveFocus();
  });

  it.each([
    ['in a conversation without a project', { projectKey: null }],
    ['for a reader outside the project', { canCreateChannel: false }],
    ['in an archived channel', { isArchived: true }],
    ['when the first message is deleted', { thread: DELETED }],
  ])('is absent %s', async (_name, options) => {
    renderPanel(options);
    await screen.findByText('No replies yet');
    expect(button()).not.toBeInTheDocument();
  });

  it.each([
    ['none for a reader outside the project', { canCreateChannel: false }, 0],
    ['none in an archived channel', { isArchived: true }, 0],
    ['its own while there is nothing to save', { thread: DELETED }, 1],
  ])('has a place in the header: %s', async (_name, options, count) => {
    renderPanel(options);
    await screen.findByText('No replies yet');
    // By the attribute: a hidden button has no accessible name.
    expect(document.querySelectorAll(`[aria-label="${ACTION}"]`)).toHaveLength(count);
  });

  it('keeps an open window with its text when the first message is deleted', async () => {
    const { readAgain } = renderPanel();
    const { user, title } = await openWindow();
    await user.type(title, ' 18');
    await readAgain(() => HttpResponse.json({ root: DELETED, replies: [], hasMore: false }));
    expect(screen.getByLabelText(/^Decision/)).toHaveValue('We take PostgreSQL 18');
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(button()).not.toBeInTheDocument();
  });

  it.each([403, 404])('closes the window when a read answers %i, and not again', async (status) => {
    const { readAgain } = renderPanel();
    const { user, title } = await openWindow();
    await user.type(title, ' 18');
    await readAgain(() =>
      HttpResponse.json(
        { statusCode: status, code: 'channel.not_found', message: 'x', error: 'x' },
        { status },
      ),
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByText('We take PostgreSQL')).not.toBeInTheDocument();
    expect(button()).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy my text' })).toBeInTheDocument();

    await readAgain(() => HttpResponse.json({ root, replies: [], hasMore: false }));
    expect(await screen.findByRole('button', { name: ACTION })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
