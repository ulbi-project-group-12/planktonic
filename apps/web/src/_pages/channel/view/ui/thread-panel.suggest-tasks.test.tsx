import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { projectKeys } from '@/entities/project';
import {
  aiOfferedHandler,
  aiRequestHandlers,
  aiTaskDraftsHandlers,
  aiTaskDraftsMock,
} from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi, startTestSession } from '@/shared/lib/testing';
import { Toaster } from '@/shared/ui/toast';
import { threadQueryKey } from '../model/thread';
import { ThreadPanel } from './thread-panel';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const ROOT = '00000000-0000-7000-8000-000000000003';

function renderPanel(
  suggestTasksIn: string | null,
  {
    deletedAt = null,
    isArchived = false,
    canCreateChannel = true,
    isPrivate = false,
    aiEnabled = true,
  }: {
    deletedAt?: string | null;
    isArchived?: boolean;
    canCreateChannel?: boolean;
    isPrivate?: boolean;
    aiEnabled?: boolean;
  } = {},
) {
  const asked = vi.fn();
  server.use(
    aiOfferedHandler(aiEnabled),
    ...aiRequestHandlers('queued'),
    http.get('*/api/workspaces/team/projects', () => {
      asked();
      return HttpResponse.json([]);
    }),
    http.get('*/api/channels/:channelId/messages/:rootId/replies', () =>
      HttpResponse.json({
        root: {
          id: ROOT,
          seq: '1',
          channelId: CHANNEL,
          authorId: '00000000-0000-7000-8000-000000000004',
          clientMsgId: '019a8f00-0000-7000-8000-000000000005',
          body: deletedAt === null ? 'root' : '',
          createdAt: '2026-12-10T10:00:00.000Z',
          version: 1,
          editedAt: null,
          deletedAt,
          deletedByModerator: false,
        },
        replies: [],
        hasMore: false,
      }),
    ),
  );
  const { queryClient } = renderWithApi(
    <>
      <ThreadPanel
        workspaceSlug="team"
        channelId={CHANNEL}
        rootId={ROOT}
        isArchived={isArchived}
        canModerate={false}
        projectKey={suggestTasksIn}
        suggestTasksIn={suggestTasksIn}
        isPrivate={isPrivate}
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
  return { asked, queryClient };
}

const button = () => screen.queryByRole('button', { name: 'Suggest tasks' });

// A new session: the drafts of the previous test are gone.
beforeEach(() => {
  startTestSession();
});

describe('ThreadPanel: "Suggest tasks" (UL-410)', () => {
  it('opens the window, and takes the focus back when it closes', async () => {
    const user = userEvent.setup();
    const { asked } = renderPanel('WEB');
    await user.click(await screen.findByRole('button', { name: 'Suggest tasks' }));
    expect(await screen.findByText('Your request is in the queue')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.getByRole('complementary', { name: 'Thread' })).toHaveFocus();
    // The projects come from the cache: the panel sends no request for them.
    expect(asked).not.toHaveBeenCalled();
  });

  it.each([true, false])('names who will see the tasks: private channel %s', async (isPrivate) => {
    const user = userEvent.setup();
    renderPanel('WEB', { isPrivate });
    server.use(
      ...aiTaskDraftsHandlers(aiTaskDraftsMock(null).slice(0, 1)),
      http.get('*/api/workspaces/team/projects/WEB/assignees', () => HttpResponse.json([])),
    );
    await user.click(await screen.findByRole('button', { name: 'Suggest tasks' }));
    await screen.findByLabelText('Title', undefined, { timeout: 4000 });
    expect(screen.queryAllByText('Everyone in “Website” will see these tasks.')).toHaveLength(
      isPrivate ? 1 : 0,
    );
  });

  it('keeps only its room while AI is switched off (UL-1029)', async () => {
    const { queryClient } = renderPanel('WEB', { aiEnabled: false });
    await screen.findByText('root');
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    expect(button()).not.toBeInTheDocument();
    // A hidden button has no accessible name to be found by.
    const kept = document.querySelector('button[aria-label="Suggest tasks"]');
    expect(kept).toBeDisabled();
    expect(kept).toHaveClass('invisible');
  });

  it('is absent without a project or the assistant', async () => {
    renderPanel(null);
    await screen.findByText('root');
    expect(button()).not.toBeInTheDocument();
  });

  it('is absent for a reader who may not create tasks in the project', async () => {
    renderPanel('WEB', { canCreateChannel: false });
    await screen.findByText('root');
    expect(button()).not.toBeInTheDocument();
  });

  it('is absent once the root is deleted', async () => {
    renderPanel('WEB', { deletedAt: '2026-12-10T11:00:00.000Z' });
    await screen.findByText('Message deleted');
    expect(button()).not.toBeInTheDocument();
  });

  it('is absent in an archived channel', async () => {
    renderPanel('WEB', { isArchived: true });
    await screen.findByText('root');
    expect(button()).not.toBeInTheDocument();
  });

  // Until UL-1075 the open window kept its text here (UL-410).
  it.each([403, 404])(
    'closes the window when a refresh answers %i, and offers the typed text to copy',
    async (status) => {
      const user = userEvent.setup();
      const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
      const { queryClient } = renderPanel('WEB');
      server.use(
        ...aiTaskDraftsHandlers(aiTaskDraftsMock(null).slice(0, 1)),
        http.get('*/api/workspaces/team/projects/WEB/assignees', () => HttpResponse.json([])),
      );
      await user.click(await screen.findByRole('button', { name: 'Suggest tasks' }));
      const title = await screen.findByLabelText('Title', undefined, { timeout: 4000 });
      await user.clear(title);
      await user.type(title, 'My own words');

      server.use(
        http.get('*/api/channels/:channelId/messages/:rootId/replies', () =>
          HttpResponse.json(
            { statusCode: status, code: 'channel.not_found', message: 'x', error: 'x' },
            { status },
          ),
        ),
      );
      await act(() => queryClient.refetchQueries({ queryKey: threadQueryKey(CHANNEL, ROOT) }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(button()).not.toBeInTheDocument();
      expect(screen.getByRole('complementary', { name: 'Thread' })).toHaveFocus();
      await user.click(screen.getByRole('button', { name: 'Copy my text' }));
      expect(writeText).toHaveBeenCalledWith('My own words');
    },
  );
});
