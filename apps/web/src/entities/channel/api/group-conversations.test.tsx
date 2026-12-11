import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { getChannelListGroupConversationsQueryKey } from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
import { useCreateGroupConversation, useGroupConversations } from './group-conversations';

const SLUG = 'group-cache-test';
const GROUP_ID = '019a8f00-0000-7000-8000-0000000000a1';
const BORIS = '019a8f00-0000-7000-8000-000000000004';
const VERA = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f';

function Groups() {
  const groups = useGroupConversations(SLUG);
  const create = useCreateGroupConversation(SLUG);
  return (
    <>
      <button
        type="button"
        onClick={() => {
          create.mutate({ userIds: [BORIS, VERA] });
        }}
      >
        Create
      </button>
      {create.isSuccess ? <span>created</span> : null}
      <ul>
        {groups.data?.map(({ channelId }) => (
          <li key={channelId}>{channelId}</li>
        ))}
      </ul>
    </>
  );
}

describe('useCreateGroupConversation', () => {
  afterEach(() => {
    server.resetHandlers();
  });

  it('shows the new group even when created during the first load of the list', async () => {
    const user = userEvent.setup();
    let releaseFirstList: (() => void) | undefined;
    let listRequests = 0;
    let created = false;
    const group = {
      channelId: GROUP_ID,
      participants: [
        { userId: BORIS, name: 'Boris', active: true },
        { userId: VERA, name: 'Vera', active: true },
      ],
      lastReadSeq: '0',
      unreadCount: 0,
      mentionCount: 0,
    };

    server.use(
      http.get(`*/api/workspaces/${SLUG}/group-conversations`, async () => {
        listRequests += 1;
        // The first list request started before the group existed and is still pending after it.
        if (listRequests === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstList = resolve;
          });
          return HttpResponse.json([]);
        }
        return HttpResponse.json(created ? [group] : []);
      }),
      http.post(`*/api/workspaces/${SLUG}/group-conversations`, () => {
        created = true;
        return HttpResponse.json({ channelId: GROUP_ID }, { status: 201 });
      }),
    );

    const { queryClient } = renderWithApi(<Groups />);
    await waitFor(() => {
      expect(releaseFirstList).toBeDefined();
    });

    await user.click(screen.getByRole('button', { name: 'Create' }));

    expect(await screen.findByText(GROUP_ID)).toBeInTheDocument();
    expect(await screen.findByText('created')).toBeInTheDocument();
    expect(listRequests).toBe(2);

    // The stale first answer, arriving late, must not replace the fresh list.
    releaseFirstList?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(queryClient.getQueryData(getChannelListGroupConversationsQueryKey(SLUG))).toEqual([
      group,
    ]);
  });
});
