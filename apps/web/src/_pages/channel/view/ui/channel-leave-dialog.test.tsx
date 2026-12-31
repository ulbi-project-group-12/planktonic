import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { MESSAGE_NEW_EVENT, type MessageNewEvent } from '@app/contracts';
import { applyChannelRemoved } from '@/entities/channel';
import {
  createQueryClient,
  getChannelGetByIdQueryKey,
  getSocket,
  sessionStore,
} from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import {
  goOffline,
  holdAnswer,
  leaveFromAnotherTab,
  renderWithApi,
  type RenderWithApiOptions,
  startTestSession,
} from '@/shared/lib/testing';
import {
  addPendingChannelSend,
  composerDraftsStore,
  confirmPendingChannelSend,
  failPendingChannelSend,
  noteDraftFiles,
  noteThreadChannel,
  resetComposerDrafts,
  setChannelDraft,
} from '../model/composer-drafts';
import { setMessageEdit } from '../model/kept-texts';
import { threadDraftKey } from '../model/thread';
import { ChannelLeaveDialog } from './channel-leave-dialog';

const replace = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }));

const CHANNEL = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e71';
const OTHER = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e72';
const ROOT = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e73';
const LEAVE_URL = `*/api/workspaces/acme/channels/${CHANNEL}/leave`;
const CHANNEL_URL = `*/api/workspaces/acme/channels/${CHANNEL}`;
const FAILED = 'Couldn’t leave the channel. Try again.';
const DRAFT = 'Your unsent draft in this channel will be deleted.';

const gone = () =>
  HttpResponse.json(
    { statusCode: 404, code: 'channel.not_found', message: 'Channel not found' },
    { status: 404 },
  );
const left = () => new HttpResponse(null, { status: 204 });
const still = () => HttpResponse.json({ id: CHANNEL });
const broken = () => new HttpResponse(null, { status: 503 });

let nextId = 0;
function addSend(key = CHANNEL, status: 'pending' | 'failed' = 'pending'): string {
  nextId += 1;
  const clientMsgId = `0190f5a2-7c1e-7b3a-9f4d-${String(nextId).padStart(12, '0')}`;
  addPendingChannelSend(key, { clientMsgId, body: 'hi', createdAt: nextId, status: 'pending' });
  if (status === 'failed') {
    failPendingChannelSend(key, clientMsgId, { retryable: true, reason: 'network' });
  }
  return clientMsgId;
}

/** What is kept of the channel, its thread and another channel. */
function kept() {
  const { drafts, pendingSends } = composerDraftsStore.getState();
  return {
    drafts: Object.entries(drafts).flatMap(([key, text]) => (text ? [key] : [])),
    sends: Object.entries(pendingSends).flatMap(([key, rows]) => rows.map(() => key)),
  };
}

function open(
  options: RenderWithApiOptions & { kind?: 'channel' | 'group'; button?: string } = {},
) {
  const { kind, button = 'Leave channel', ...rest } = options;
  const view = renderWithApi(
    <ChannelLeaveDialog workspaceSlug="acme" channelId={CHANNEL} kind={kind} />,
    rest,
  );
  const user = userEvent.setup();
  return {
    ...view,
    user,
    show: async () => {
      await user.click(screen.getByRole('button', { name: button }));
      return await screen.findByRole('dialog');
    },
  };
}

/** Answers the leave and the reads of the channel, and counts both. */
function answers(leave: () => Response, read: () => Response = gone) {
  const asked = { leaves: 0, reads: 0 };
  server.use(
    http.post(LEAVE_URL, () => {
      asked.leaves += 1;
      return leave();
    }),
    http.get(CHANNEL_URL, () => {
      asked.reads += 1;
      return read();
    }),
  );
  return asked;
}

const confirm = () => screen.getByRole('button', { name: 'Leave' });

/** An event of the socket, as its listeners get it. */
function emit(event: typeof MESSAGE_NEW_EVENT, payload: unknown): void {
  for (const listener of getSocket().listeners(event)) (listener as (p: unknown) => void)(payload);
}

beforeEach(() => {
  resetComposerDrafts();
  noteDraftFiles(CHANNEL, false);
  replace.mockReset();
  window.history.replaceState(null, '', `/workspaces/acme/channels/${CHANNEL}`);
});

describe('what the question about leaving names (UL-1021)', () => {
  it('reads as before with nothing unsent', async () => {
    addSend(OTHER);
    setChannelDraft(OTHER, 'elsewhere');
    setChannelDraft(CHANNEL, '  \n');
    const dialog = await open().show();
    expect(dialog).toHaveAccessibleDescription(
      'You’ll lose access to the channel and its message history.',
    );
    expect(dialog).not.toHaveTextContent('deleted');
  });

  it('names the draft, as part of what a screen reader reads', async () => {
    setChannelDraft(CHANNEL, 'half a thought');
    expect(await open().show()).toHaveAccessibleDescription(
      `You’ll lose access to the channel and its message history. ${DRAFT}`,
    );
  });

  it('counts a message that is being sent and one that failed', async () => {
    addSend();
    addSend(CHANNEL, 'failed');
    expect(await open().show()).toHaveAccessibleDescription(
      /2 unsent messages in this channel will be deleted\.$/,
    );
  });

  it('counts the reply and the draft of a thread of the channel only', async () => {
    noteThreadChannel(threadDraftKey(ROOT), CHANNEL);
    noteThreadChannel(threadDraftKey(OTHER), OTHER);
    addSend(threadDraftKey(ROOT));
    addSend(threadDraftKey(OTHER));
    setChannelDraft(threadDraftKey(ROOT), 'a reply');
    expect(await open().show()).toHaveAccessibleDescription(
      /Your draft and 1 unsent message in this channel will be deleted\.$/,
    );
  });

  it('counts chosen files, also while they are uploading', async () => {
    const dialog = await open().show();
    act(() => {
      noteDraftFiles(CHANNEL, true);
    });
    expect(dialog).toHaveAccessibleDescription(new RegExp(DRAFT));
  });

  it.each([
    ['changed', 'new text', true],
    ['untouched', 'old text', false],
  ])('an open edit that is %s: named is %s', async (_, text, isNamed) => {
    setMessageEdit(CHANNEL, {
      channelId: CHANNEL,
      messageId: ROOT,
      seq: '1',
      text,
      picks: [],
      initialText: 'old text',
      version: 1,
      latest: null,
      latestStatus: 'idle',
      latestRead: 0,
      error: null,
      session: 1,
      saving: null,
    });
    const dialog = await open().show();
    expect(dialog.textContent.includes(DRAFT)).toBe(isNamed);
  });

  it('follows what is sent, fails and is added while it is open, and keeps its place', async () => {
    const first = addSend();
    const dialog = await open().show();
    const warning = () => dialog.querySelector('[data-slot=alert]');
    expect(dialog).toHaveTextContent('1 unsent message in');
    act(() => {
      addSend();
    });
    expect(dialog).toHaveTextContent('2 unsent messages in');
    act(() => {
      failPendingChannelSend(CHANNEL, first, { retryable: true, reason: 'network' });
    });
    expect(dialog).toHaveTextContent('2 unsent messages in');
    act(() => {
      for (const row of composerDraftsStore.getState().pendingSends[CHANNEL] ?? []) {
        confirmPendingChannelSend(CHANNEL, row.clientMsgId);
      }
    });
    // The buttons do not move under the pointer, and nobody reads the old text.
    expect(warning()?.parentElement).toHaveClass('invisible');
    expect(dialog).toHaveAccessibleDescription(
      'You’ll lose access to the channel and its message history.',
    );
  });

  it('never gets lower while it is open, whatever the text is', async () => {
    let grown = () => undefined as unknown;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          grown = callback;
        }
        observe() {
          grown();
        }
        disconnect() {
          grown = () => undefined;
        }
      },
    );
    let lines = 2;
    // As a browser: the text, but not less than the least height.
    const height = vi
      .spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return Math.max(lines * 20, Number.parseInt(this.style.minHeight) || 0);
      });
    onTestFinished(() => {
      height.mockRestore();
      vi.unstubAllGlobals();
    });
    addSend();
    setChannelDraft(CHANNEL, 'text');
    const dialog = await open().show();
    const block = () => dialog.querySelector('[data-slot=alert]')?.parentElement;
    expect(block()).toHaveStyle({ minHeight: '40px' });
    lines = 1;
    act(() => {
      setChannelDraft(CHANNEL, '');
      grown();
    });
    expect(block()).toHaveStyle({ minHeight: '40px' });
    lines = 3;
    act(() => {
      grown();
    });
    expect(block()).toHaveStyle({ minHeight: '60px' });
  });

  it('does not keep the place for the next time it is opened', async () => {
    const id = addSend();
    const { user, show } = open();
    await show();
    act(() => {
      confirmPendingChannelSend(CHANNEL, id);
    });
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect((await show()).querySelector('[data-slot=alert]')).toBeNull();
  });

  it.each([
    [1, 'Будет удалено 1 неотправленное сообщение в этой группе.'],
    [2, 'Будут удалены 2 неотправленных сообщения в этой группе.'],
    [5, 'Будет удалено 5 неотправленных сообщений в этой группе.'],
  ])('counts %i in Russian, for a group', async (count, text) => {
    for (let i = 0; i < count; i += 1) addSend();
    const { show } = open({ kind: 'group', locale: 'ru', button: 'Выйти из группы' });
    expect(await show()).toHaveTextContent(text);
  });
});

describe('what is deleted, and when (UL-1021)', () => {
  const UNSENT = { drafts: [CHANNEL, threadDraftKey(ROOT), OTHER], sends: [CHANNEL, OTHER] };
  const ELSEWHERE = { drafts: [OTHER], sends: [OTHER] };

  beforeEach(() => {
    noteThreadChannel(threadDraftKey(ROOT), CHANNEL);
    setChannelDraft(CHANNEL, 'text');
    setChannelDraft(threadDraftKey(ROOT), 'reply');
    setChannelDraft(OTHER, 'other');
    addSend(CHANNEL, 'failed');
    addSend(OTHER);
  });

  it.each([
    ['a 204', left],
    ['"not found": the person is out already', gone],
  ])('deletes it after %s, with one request', async (_, answer) => {
    const asked = answers(answer);
    const { user, show } = open();
    await show();
    expect(kept()).toEqual(UNSENT);
    await user.click(confirm());
    await waitFor(() => {
      expect(replace).toHaveBeenCalledWith('/workspaces/acme');
    });
    expect(kept()).toEqual(ELSEWHERE);
    expect(asked).toEqual({ leaves: 1, reads: 0 });
  });

  it.each([
    ['503', broken],
    ['404 that is not of the channel', () => new HttpResponse(null, { status: 404 })],
    ['403', () => new HttpResponse(null, { status: 403 })],
    ['429', () => new HttpResponse(null, { status: 429 })],
    ['lost answer', () => HttpResponse.error()],
  ])('keeps it after a %s, says so, and another press asks again', async (_, answer) => {
    let isBroken = true;
    const asked = answers(() => (isBroken ? answer() : gone()));
    const { user, show } = open();
    const dialog = await show();
    await user.click(confirm());
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(FAILED);
    expect(kept()).toEqual(UNSENT);
    expect(replace).not.toHaveBeenCalled();
    isBroken = false;
    await user.click(confirm());
    await waitFor(() => {
      expect(kept()).toEqual(ELSEWHERE);
    });
    expect(asked).toEqual({ leaves: 2, reads: 0 });
  });

  it('keeps it offline', async () => {
    const { user, show } = open();
    const dialog = await show();
    const network = goOffline(server);
    await user.click(confirm());
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(FAILED);
    expect(await network.comeBack()).toEqual([]);
    expect(kept()).toEqual(UNSENT);
  });

  it.each(['{Escape}', 'Cancel'])('keeps it after %s, and gives the focus back', async (way) => {
    const asked = answers(left);
    const { user, show } = open();
    await show();
    if (way === 'Cancel') await user.click(screen.getByRole('button', { name: way }));
    else await user.keyboard(way);
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Leave channel' })).toHaveFocus();
    });
    expect(kept()).toEqual(UNSENT);
    expect(asked.leaves).toBe(0);
  });

  it('sends one request for two presses in one frame, and Escape does not close it', async () => {
    const held = holdAnswer(left);
    let leaves = 0;
    server.use(
      http.post(LEAVE_URL, () => {
        leaves += 1;
        return held.handler();
      }),
    );
    const { user, show } = open();
    await show();
    const button = confirm();
    act(() => {
      button.click();
      button.click();
    });
    await held.asked;
    await user.keyboard('{Escape}');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    held.answer();
    await waitFor(() => {
      expect(replace).toHaveBeenCalledOnce();
    });
    expect(leaves).toBe(1);
  });

  /** A leave whose answer waits while `during` happens. */
  async function leaveWhile(
    answer: () => Response,
    read: () => Response,
    during: (client: ReturnType<typeof createQueryClient>) => unknown,
  ) {
    const held = holdAnswer(answer);
    let reads = 0;
    server.use(
      http.post(LEAVE_URL, held.handler),
      http.get(CHANNEL_URL, () => {
        reads += 1;
        return read();
      }),
    );
    const { user, show, queryClient } = open();
    await show();
    await user.click(confirm());
    await held.asked;
    await act(async () => {
      await during(queryClient);
    });
    held.answer();
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Leaving…' })).not.toBeInTheDocument();
    });
    return () => reads;
  }

  const readsChannel = (client: ReturnType<typeof createQueryClient>) =>
    client.query({
      queryKey: getChannelGetByIdQueryKey('acme', CHANNEL),
      queryFn: () => ({ id: CHANNEL }),
    });
  const message: MessageNewEvent = {
    message: {
      id: ROOT,
      seq: '1',
      channelId: CHANNEL.toUpperCase(),
      authorId: OTHER,
      clientMsgId: ROOT,
      body: 'hi',
      createdAt: '2026-12-31T10:00:00.000Z',
      version: 1,
      editedAt: null,
      deletedAt: null,
      deletedByModerator: false,
    },
  };

  it.each([
    ['a read that has the channel', readsChannel],
    [
      'a list that has the channel',
      (client: ReturnType<typeof createQueryClient>) =>
        client.query({
          queryKey: ['/api/workspaces/acme/group-conversations'],
          queryFn: () => [{ channelId: CHANNEL }],
        }),
    ],
    [
      'a live message',
      () => {
        emit(MESSAGE_NEW_EVENT, message);
      },
    ],
  ])('asks the channel again after %s during the leave', async (_, during) => {
    const reads = await leaveWhile(left, still, during);
    expect(await screen.findByRole('alert')).toHaveTextContent(FAILED);
    expect(reads()).toBe(1);
    expect(kept()).toEqual(UNSENT);
  });

  it('deletes it when the channel then says that the person is out', async () => {
    const reads = await leaveWhile(left, gone, readsChannel);
    expect(reads()).toBe(1);
    expect(kept()).toEqual(ELSEWHERE);
  });

  it('keeps it when the channel gives no clear answer', async () => {
    await leaveWhile(left, broken, readsChannel);
    expect(await screen.findByRole('alert')).toHaveTextContent(FAILED);
    expect(kept()).toEqual(UNSENT);
  });

  it('takes a live message from before the removal for an old one', async () => {
    const reads = await leaveWhile(left, still, (client) => {
      emit(MESSAGE_NEW_EVENT, message);
      void applyChannelRemoved(client, { channelIds: [CHANNEL] });
    });
    expect(reads()).toBe(0);
    expect(kept()).toEqual(ELSEWHERE);
  });

  it('asks the channel when the answer is lost but the removal was heard', async () => {
    const reads = await leaveWhile(broken, gone, (client) =>
      applyChannelRemoved(client, { channelIds: [CHANNEL] }),
    );
    expect(reads()).toBe(1);
    expect(kept()).toEqual(ELSEWHERE);
  });

  it('does not delete or go anywhere for the next account', async () => {
    startTestSession();
    const held = holdAnswer(left);
    server.use(http.post(LEAVE_URL, held.handler));
    const { user, show, queryClient } = open();
    await show();
    await user.click(confirm());
    await held.asked;
    await act(async () => {
      await leaveFromAnotherTab({ queryClient, nextUserSignsIn: true });
    });
    setChannelDraft(CHANNEL, 'of the next account');
    held.answer();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(sessionStore.getState().accessToken).toBeDefined();
    expect(kept().drafts).toEqual([CHANNEL]);
    expect(replace).not.toHaveBeenCalled();
  });

  it('decides after the page has gone too, and leaves the person where they are', async () => {
    const held = holdAnswer(left);
    server.use(http.post(LEAVE_URL, held.handler));
    const { user, show, unmount } = open();
    await show();
    await user.click(confirm());
    await held.asked;
    unmount();
    window.history.replaceState(null, '', '/workspaces/acme');
    held.answer();
    await waitFor(() => {
      expect(kept()).toEqual(ELSEWHERE);
    });
    expect(replace).not.toHaveBeenCalled();
  });
});
