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

  it('opens an address in capital letters as the same channel and message (UL-861)', async () => {
    const element = await ChannelPage({
      params: Promise.resolve({ workspaceSlug: 'My-Team', channelId: UUID.toUpperCase() }),
      searchParams: Promise.resolve({ message: UUID.toUpperCase() }),
    });
    expect(element.props).toMatchObject({
      workspaceSlug: 'My-Team',
      channelId: UUID,
      targetMessageId: UUID,
    });
  });

  it('passes a seq from ?aroundSeq= on as the message to open (UL-366)', async () => {
    const element = await ChannelPage({
      params: Promise.resolve({ workspaceSlug: 'my-team', channelId: UUID }),
      searchParams: Promise.resolve({ aroundSeq: '42' }),
    });
    expect(element.props).toMatchObject({ jumpToSeq: '42' });
  });

  it('looks for ?message= in the feed, unless it is a reply of ?thread= (UL-841)', async () => {
    const targetOf = async (query: Record<string, string>) => {
      const element = await ChannelPage({
        params: Promise.resolve({ workspaceSlug: 'my-team', channelId: UUID }),
        searchParams: Promise.resolve(query),
      });
      return (element.props as { targetMessageId?: string }).targetMessageId;
    };
    expect(await targetOf({ message: UUID })).toBe(UUID);
    expect(await targetOf({ message: UUID, thread: UUID })).toBeUndefined();
  });

  it.each([['0'], ['-1'], ['abc'], ['4.2'], ['9'.repeat(19)], [['1', '2']]])(
    'ignores ?aroundSeq=%s that is not a seq',
    async (aroundSeq) => {
      const element = await ChannelPage({
        params: Promise.resolve({ workspaceSlug: 'my-team', channelId: UUID }),
        searchParams: Promise.resolve({ aroundSeq }),
      });
      expect(element.props).toMatchObject({ jumpToSeq: null });
    },
  );

  it.each(['123', 'general', ''])('calls notFound for %s', async (channelId) => {
    await expect(
      ChannelPage({ params: Promise.resolve({ workspaceSlug: 'my-team', channelId }) }),
    ).rejects.toThrow('NEXT_NOT_FOUND');
  });
});
