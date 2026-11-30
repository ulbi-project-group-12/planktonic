import { describe, expect, it, vi } from 'vitest';
import { ChannelPage } from './channel-page';
import { ChannelView } from './channel-view';

const notFoundMock = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
);

vi.mock('next/navigation', () => ({ notFound: notFoundMock }));

const UUID = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f';

describe('ChannelPage', () => {
  it('renders the channel view for a uuid channel id', async () => {
    const element = await ChannelPage({
      params: Promise.resolve({ workspaceSlug: 'my-team', channelId: UUID }),
    });
    expect(element.type).toBe(ChannelView);
    expect(element.props).toMatchObject({ workspaceSlug: 'my-team', channelId: UUID });
    expect(notFoundMock).not.toHaveBeenCalled();
  });

  it.each(['123', 'general', ''])('calls notFound for %s', async (channelId) => {
    await expect(
      ChannelPage({ params: Promise.resolve({ workspaceSlug: 'my-team', channelId }) }),
    ).rejects.toThrow('NEXT_NOT_FOUND');
  });
});
