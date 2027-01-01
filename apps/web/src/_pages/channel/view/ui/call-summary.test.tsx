import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand';
import { MESSAGE_BODY_MAX_LENGTH } from '@app/contracts';
import type { VoiceRoomStore } from '@/features/voice-room';
import { createQueryClient } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { hasPendingChannelSend, resetComposerDrafts } from '../model/composer-drafts';
import { messagesQueryKey } from '../model/messages';
import { CallSummary, callSummaryBody } from './call-summary';

const CHANNEL = '00000000-0000-7000-8000-000000000001';

/** A voice store in the given state; CallSummary only reads `status` and `channelId`. */
function voiceStore(
  status: 'idle' | 'connecting' | 'connected' | 'reconnecting',
  channelId: string | null,
) {
  return createStore(() => ({ status, channelId })) as unknown as VoiceRoomStore;
}

/** Captures what the API receives for this channel; answers once `gate` resolves. */
function capturePosts(gate: Promise<void> = Promise.resolve()) {
  const posts: { body: string; clientMsgId: string }[] = [];
  server.use(
    http.post(`*/api/channels/${CHANNEL}/messages`, async ({ request }) => {
      const data = (await request.json()) as { body: string; clientMsgId: string };
      posts.push(data);
      await gate;
      return HttpResponse.json(
        {
          id: `msg-${String(posts.length)}`,
          seq: String(posts.length),
          channelId: CHANNEL,
          authorId: 'user',
          clientMsgId: data.clientMsgId,
          body: data.body,
          createdAt: new Date().toISOString(),
        },
        { status: 201 },
      );
    }),
  );
  return posts;
}

describe('CallSummary (UL-448)', () => {
  beforeEach(() => {
    resetComposerDrafts();
  });

  it('holds its place while the call connects, so that nothing moves when it comes', () => {
    const store = voiceStore('connecting', CHANNEL);
    const { container } = renderWithApi(<CallSummary channelId={CHANNEL} voiceStore={store} />);
    const place = () => container.querySelector('[data-slot=call-summary-place]');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(place()).toHaveAttribute('aria-hidden', 'true');
    expect(place()).toHaveClass('desktop-s:block', 'size-10');

    act(() => {
      store.setState({ status: 'connected' });
    });
    expect(screen.getByRole('button', { name: 'Write up agreements' })).toHaveClass(
      'desktop-s:size-10',
    );
    expect(place()).toBeNull();
  });

  it.each([
    ['no call', voiceStore('idle', null)],
    ["another channel's call", voiceStore('connected', 'other')],
  ])('is not offered with %s', (_case, store) => {
    renderWithApi(<CallSummary channelId={CHANNEL} voiceStore={store} />);

    expect(screen.queryByRole('button', { name: 'Write up agreements' })).toBeNull();
  });

  it('posts the summary to the channel as a regular message with the marker', async () => {
    let answer: () => void = () => {};
    const posts = capturePosts(
      new Promise<void>((resolve) => {
        answer = resolve;
      }),
    );
    const onSend = vi.fn();
    const user = userEvent.setup();
    // The feed's cache, as when ChannelMessages is mounted: the 201 confirms the row into it.
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(messagesQueryKey(CHANNEL), {
      pages: [{ messages: [], hasMore: false }],
      pageParams: [null],
    });
    renderWithApi(
      <CallSummary
        channelId={CHANNEL}
        onSend={onSend}
        voiceStore={voiceStore('connected', CHANNEL)}
      />,
      { queryClient },
    );

    await user.click(screen.getByRole('button', { name: 'Write up agreements' }));
    await user.type(
      screen.getByLabelText('What did you agree on?'),
      '  Ship UL-448 on Friday, Ada reviews  ',
    );
    await user.click(screen.getByRole('button', { name: 'Post to channel' }));

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => {
      expect(posts).toHaveLength(1);
    });
    expect(posts[0]?.body).toBe('**Call summary:** Ship UL-448 on Friday, Ada reviews');
    // Like a composer send: an optimistic row under the same key until the server confirms it.
    expect(hasPendingChannelSend(CHANNEL, posts[0]?.clientMsgId ?? '')).toBe(true);

    answer();
    await waitFor(() => {
      expect(hasPendingChannelSend(CHANNEL, posts[0]?.clientMsgId ?? '')).toBe(false);
    });
    const feed = queryClient.getQueryData<{ pages: { messages: { body: string }[] }[] }>(
      messagesQueryKey(CHANNEL),
    );
    expect(feed?.pages.flatMap((page) => page.messages).map((m) => m.body)).toEqual([
      '**Call summary:** Ship UL-448 on Friday, Ada reviews',
    ]);
  });

  it('uses a new clientMsgId for every summary', async () => {
    const posts = capturePosts();
    const user = userEvent.setup();
    renderWithApi(
      <CallSummary channelId={CHANNEL} voiceStore={voiceStore('connected', CHANNEL)} />,
    );

    for (const text of ['First', 'Second']) {
      await user.click(screen.getByRole('button', { name: 'Write up agreements' }));
      await user.type(screen.getByLabelText('What did you agree on?'), text);
      await user.click(screen.getByRole('button', { name: 'Post to channel' }));
    }

    await waitFor(() => {
      expect(posts).toHaveLength(2);
    });
    expect(posts[0]?.clientMsgId).not.toBe(posts[1]?.clientMsgId);
  });

  it('refuses an empty summary and one over the message limit', async () => {
    const posts = capturePosts();
    const user = userEvent.setup();
    renderWithApi(
      <CallSummary channelId={CHANNEL} voiceStore={voiceStore('connected', CHANNEL)} />,
    );
    await user.click(screen.getByRole('button', { name: 'Write up agreements' }));
    const field = screen.getByLabelText('What did you agree on?');

    await user.type(field, '   ');
    await user.click(screen.getByRole('button', { name: 'Post to channel' }));
    expect(await screen.findByText('Write what you agreed on.')).toBeInTheDocument();

    const max = MESSAGE_BODY_MAX_LENGTH - callSummaryBody('Call summary', '').length;
    await user.clear(field);
    await user.click(field);
    await user.paste('x'.repeat(max + 1));
    await user.click(screen.getByRole('button', { name: 'Post to channel' }));
    expect(
      await screen.findByText(`Too long: at most ${String(max)} characters.`),
    ).toBeInTheDocument();

    expect(posts).toHaveLength(0);
  });

  it('cancels without sending and starts empty next time', async () => {
    const posts = capturePosts();
    const user = userEvent.setup();
    renderWithApi(
      <CallSummary channelId={CHANNEL} voiceStore={voiceStore('reconnecting', CHANNEL)} />,
    );

    await user.click(screen.getByRole('button', { name: 'Write up agreements' }));
    await user.type(screen.getByLabelText('What did you agree on?'), 'Draft');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Write up agreements' }));
    expect(screen.getByLabelText('What did you agree on?')).toHaveValue('');
    expect(posts).toHaveLength(0);
  });

  it('keeps the form open when the call ends while the user writes', async () => {
    const store = createStore<{ status: string; channelId: string | null }>(() => ({
      status: 'connected',
      channelId: CHANNEL,
    }));
    const user = userEvent.setup();
    renderWithApi(
      <CallSummary channelId={CHANNEL} voiceStore={store as unknown as VoiceRoomStore} />,
    );
    await user.click(screen.getByRole('button', { name: 'Write up agreements' }));
    await user.type(screen.getByLabelText('What did you agree on?'), 'Almost done');

    store.setState({ status: 'idle', channelId: null });

    expect(screen.getByLabelText('What did you agree on?')).toHaveValue('Almost done');
  });

  it('lets a started write-up be reopened and sent after the call ends', async () => {
    const posts = capturePosts();
    const store = createStore<{ status: string; channelId: string | null }>(() => ({
      status: 'connected',
      channelId: CHANNEL,
    }));
    const user = userEvent.setup();
    renderWithApi(
      <CallSummary channelId={CHANNEL} voiceStore={store as unknown as VoiceRoomStore} />,
    );
    await user.click(screen.getByRole('button', { name: 'Write up agreements' }));
    await user.type(screen.getByLabelText('What did you agree on?'), 'We ship on Friday');
    store.setState({ status: 'idle', channelId: null });
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    await user.click(screen.getByRole('button', { name: 'Write up agreements' }));
    await user.click(screen.getByRole('button', { name: 'Post to channel' }));

    await waitFor(() => {
      expect(posts).toHaveLength(1);
    });
    // Sent: with no call and no draft left, a new write-up is not offered.
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Write up agreements' })).toBeNull();
    });
  });

  it('keeps the text when the form is dismissed with Escape', async () => {
    const posts = capturePosts();
    const user = userEvent.setup();
    renderWithApi(
      <CallSummary channelId={CHANNEL} voiceStore={voiceStore('connected', CHANNEL)} />,
    );

    await user.click(screen.getByRole('button', { name: 'Write up agreements' }));
    await user.type(screen.getByLabelText('What did you agree on?'), 'Long write-up');
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    await user.click(screen.getByRole('button', { name: 'Write up agreements' }));
    expect(screen.getByLabelText('What did you agree on?')).toHaveValue('Long write-up');
    expect(posts).toHaveLength(0);
  });

  it('explains why it cannot post in an archived channel', async () => {
    const store = createStore<{ status: string; channelId: string | null }>(() => ({
      status: 'connected',
      channelId: CHANNEL,
    }));
    const user = userEvent.setup();
    const { rerender } = renderWithApi(
      <CallSummary channelId={CHANNEL} voiceStore={store as unknown as VoiceRoomStore} />,
    );
    await user.click(screen.getByRole('button', { name: 'Write up agreements' }));

    rerender(
      <CallSummary channelId={CHANNEL} disabled voiceStore={store as unknown as VoiceRoomStore} />,
    );

    expect(screen.getByRole('button', { name: 'Post to channel' })).toBeDisabled();
    expect(
      screen.getByText('The channel is archived: the summary can no longer be posted here.'),
    ).toBeInTheDocument();
  });

  it('keeps the text and posts nothing while the channel is not confirmed (UL-1120)', async () => {
    const store = voiceStore('connected', CHANNEL);
    const posts = capturePosts();
    const user = userEvent.setup();
    const summary = (isWaiting: boolean) => (
      <CallSummary channelId={CHANNEL} isWaiting={isWaiting} voiceStore={store} />
    );
    const { rerender } = renderWithApi(summary(false));
    await user.click(screen.getByRole('button', { name: 'Write up agreements' }));
    const text = screen.getByLabelText('What did you agree on?');
    await user.type(text, 'Ship it');
    rerender(summary(true));
    expect(screen.getByRole('button', { name: 'Post to channel' })).toBeDisabled();
    expect(screen.getByText(/once the page has loaded again/)).toBeInTheDocument();
    fireEvent.submit(text.closest('form')!);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(posts).toHaveLength(0);
    expect(text).toHaveValue('Ship it');

    rerender(summary(false));
    await user.click(screen.getByRole('button', { name: 'Post to channel' }));
    await waitFor(() => {
      expect(posts).toHaveLength(1);
    });
  });
});
