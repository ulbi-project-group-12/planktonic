import { useState } from 'react';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { channelKeys, useUpdateChannel } from './channels';

const SLUG = 'cache-test';
const KEY = 'WEB';
const CHANNEL_ID = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f';

function Updater() {
  const update = useUpdateChannel(SLUG, CHANNEL_ID);
  const [error, setError] = useState<Error | null>(null);
  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await update.mutateAsync({
            slug: SLUG,
            channelId: CHANNEL_ID,
            data: { name: 'новое', description: 'новое описание' },
          });
        } catch (e) {
          setError(e as Error);
        }
      }}
    >
      Обновить
      {error ? <span role="alert">{error.message}</span> : null}
    </button>
  );
}

describe('useUpdateChannel cache update', () => {
  beforeEach(() => {
    server.resetHandlers();
  });

  it('updates the channel detail and channel lists without touching the project detail cache', async () => {
    const user = userEvent.setup();

    const detail = {
      id: CHANNEL_ID,
      name: 'старый',
      description: 'старое описание',
      type: 'PUBLIC' as const,
      archivedAt: null,
      canManageChannel: true,
    };

    const list = [
      {
        id: CHANNEL_ID,
        name: 'старый',
        description: 'старое описание',
        type: 'PUBLIC' as const,
        archivedAt: null,
      },
    ];

    const projectDetail = {
      id: 'project-id',
      key: KEY,
      name: 'Проект',
      description: 'описание проекта',
    };

    const otherSlug = 'other-workspace';
    const otherList = [{ ...list[0], id: 'other-channel-id', name: 'другой' }];

    server.use(
      http.patch(`*/api/workspaces/${SLUG}/channels/${CHANNEL_ID}`, async ({ request }) => {
        const body: unknown = await request.json();
        expect(body).toEqual({ name: 'новое', description: 'новое описание' });
        return HttpResponse.json({
          ...detail,
          name: 'новое',
          description: 'новое описание',
        });
      }),
    );

    const { queryClient } = renderWithApi(<Updater />);
    queryClient.setQueryData(channelKeys.detail(SLUG, CHANNEL_ID), detail);
    queryClient.setQueryData([`/api/workspaces/${SLUG}/projects/${KEY}`], projectDetail);
    queryClient.setQueryData([`/api/workspaces/${SLUG}/projects/${KEY}/channels`], list);
    queryClient.setQueryData([`/api/workspaces/${otherSlug}/projects/${KEY}/channels`], otherList);

    await user.click(screen.getByRole('button', { name: 'Обновить' }));

    await waitFor(() => {
      expect(queryClient.getQueryData(channelKeys.detail(SLUG, CHANNEL_ID))).toEqual(
        expect.objectContaining({
          name: 'новое',
          description: 'новое описание',
        }),
      );
    });

    expect(queryClient.getQueryData([`/api/workspaces/${SLUG}/projects/${KEY}/channels`])).toEqual([
      expect.objectContaining({ id: CHANNEL_ID, name: 'новое', description: 'новое описание' }),
    ]);

    expect(queryClient.getQueryData([`/api/workspaces/${SLUG}/projects/${KEY}`])).toEqual(
      projectDetail,
    );

    expect(
      queryClient.getQueryData([`/api/workspaces/${otherSlug}/projects/${KEY}/channels`]),
    ).toEqual(otherList);
  });
});
