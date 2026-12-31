import { act, fireEvent, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  CreateMessageBody,
  CreateScheduledMessageBody,
  type MessageResponse,
  type ScheduledMessageResponse,
} from '@app/contracts';
import {
  getScheduledMessagesListQueryKey,
  sessionStore,
  setRefreshHandler,
  signOut,
} from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { holdAnswer, renderWithApi, startTestSession } from '@/shared/lib/testing';
import * as toastModule from '@/shared/ui/toast';
import {
  getPendingChannelSend,
  getScheduleAttempt,
  noteDraftFiles,
  notePublishedKeys,
  requestToName,
  resetComposerDrafts,
  setChannelDraft,
  setChannelMentions,
  useIsKeyPublished,
} from '../model/composer-drafts';
import { messagesQueryKey } from '../model/messages';
import { MessageComposer } from './message-composer';
import { deleteUnsent } from '../model/unsent';
import { ScheduledMessagesPanel } from './scheduled-messages-panel';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const OTHER_CHANNEL = '00000000-0000-7000-8000-000000000002';
const USER = '019a8f00-0000-7000-8000-0000000000cc';
const SCHEDULED_URL = `*/api/channels/${CHANNEL}/scheduled-messages`;

/** The file store is another origin. */
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'PUT',
  'Access-Control-Allow-Headers': '*',
};

const refusal = (status: number, code: string) =>
  HttpResponse.json({ statusCode: status, code, message: code, error: code }, { status });

/**
 * A server that treats a key as the real one does. `ScheduledMessagesService.create`: a stored key
 * gives its row back whatever else the request says, and the time is checked only for a new one.
 * `MessagesService.create`: a key that is a message already gives that message back, unless it went
 * out as a scheduled message with another text. A row whose key is an ordinary message is settled at
 * once: sent, or failed when its text is another one (UL-1051).
 */
function fakeServer() {
  const rows = new Map<string, ScheduledMessageResponse>();
  const published = new Map<string, MessageResponse>();
  /** Requests that got no answer and have not reached the server yet. */
  const onTheWay: CreateScheduledMessageBody[] = [];
  const settled = (row: ScheduledMessageResponse): ScheduledMessageResponse => {
    const message = published.get(row.clientMsgId);
    if (message === undefined || row.status !== 'pending') return row;
    return message.body === row.body
      ? { ...row, status: 'sent' }
      : { ...row, status: 'failed', failureCode: 'scheduled_message.already_sent' };
  };
  const store = (input: CreateScheduledMessageBody) => {
    const row =
      rows.get(input.clientMsgId) ??
      settled({
        id: crypto.randomUUID(),
        channelId: CHANNEL,
        ...input,
        status: 'pending',
        failureCode: null,
        createdAt: new Date().toISOString(),
      });
    rows.set(input.clientMsgId, row);
    return row;
  };
  const publish = (clientMsgId: string, body: string) => {
    const message: MessageResponse = published.get(clientMsgId) ?? {
      id: crypto.randomUUID(),
      seq: String(published.size + 1),
      channelId: CHANNEL,
      authorId: USER,
      clientMsgId,
      body,
      createdAt: new Date().toISOString(),
      version: 1,
      editedAt: null,
      deletedAt: null,
      deletedByModerator: false,
    };
    published.set(clientMsgId, message);
    const row = rows.get(clientMsgId);
    if (row) rows.set(clientMsgId, settled(row));
    return message;
  };
  const state = {
    rows,
    /** Every POST that schedules or asks. */
    posts: [] as CreateScheduledMessageBody[],
    /** Ordinary sends. */
    sends: [] as CreateMessageBody[],
    listReads: 0,
    /** What becomes of the next schedule requests, first one first. */
    next: [] as ('storedAndLost' | 'lost' | 'late' | (() => Response | Promise<Response>))[],
    /** Runs before the server looks at a POST: what else happens in between. */
    meanwhile: () => undefined as unknown,
    list: undefined as undefined | (() => Response | Promise<Response>),
    only: () => {
      const [row] = [...rows.values()];
      if (row === undefined || rows.size > 1) throw new Error('expected one scheduled message');
      return row;
    },
    /** The requests that were on their way arrive. */
    arriveLate: () => {
      for (const input of onTheWay.splice(0)) store(input);
    },
    /** The worker sends every scheduled message. */
    timeComes: () => {
      for (const [key, row] of rows) {
        if (row.status !== 'pending') continue;
        publish(key, row.body);
      }
    },
    /** The texts of the channel's messages. */
    published: () => [...published.values()].map((message) => message.body),
  };
  server.use(
    http.post(SCHEDULED_URL, async ({ request }) => {
      const input = CreateScheduledMessageBody.parse(await request.json());
      state.posts.push(input);
      state.meanwhile();
      const fate = state.next.shift();
      if (fate === 'lost') {
        onTheWay.push(input);
        return HttpResponse.error();
      }
      if (typeof fate === 'function') return fate();
      // 'late': its time has passed on the way.
      const isPast = fate === 'late' || Date.parse(input.sendAt) <= Date.now();
      if (!rows.has(input.clientMsgId) && isPast) {
        return refusal(400, 'scheduled_message.send_at_invalid');
      }
      const row = store(input);
      return fate === 'storedAndLost'
        ? HttpResponse.error()
        : HttpResponse.json(row, { status: 201 });
    }),
    http.get('*/api/scheduled-messages', () => {
      state.listReads += 1;
      if (state.list) return state.list();
      return HttpResponse.json({
        scheduledMessages: [...rows.values()].filter((row) => row.status !== 'sent'),
      });
    }),
    http.post(`*/api/channels/${CHANNEL}/messages`, async ({ request }) => {
      const input = CreateMessageBody.parse(await request.json());
      state.sends.push(input);
      state.meanwhile();
      const scheduled = rows.get(input.clientMsgId);
      if (scheduled?.status === 'sent' && scheduled.body !== input.body) {
        return refusal(409, 'message.client_msg_id_reused');
      }
      return HttpResponse.json(publish(input.clientMsgId, input.body), { status: 201 });
    }),
  );
  return state;
}

const composer = (channelId = CHANNEL) => (
  <MessageComposer key={channelId} channelId={channelId} channelName="general" isArchived={false} />
);

const field = () => screen.getByLabelText('Message');
const sendButton = () => screen.getByRole('button', { name: 'Send' });

function spyOnToasts() {
  const toast = vi.spyOn(toastModule, 'toast');
  onTestFinished(() => {
    toast.mockRestore();
  });
  return {
    titles: () => toast.mock.calls.map(([input]) => input.title),
    last: () => toast.mock.lastCall?.[0],
  };
}

type User = ReturnType<typeof userEvent.setup>;

async function pickTime(user: User, name = /In 1 hour/) {
  await user.click(screen.getByRole('button', { name: 'Schedule message' }));
  await user.click(await screen.findByRole('menuitem', { name }));
}

/** The file store takes every file. */
function acceptUploads() {
  const file = {
    id: '019a8f00-0000-7000-8000-0000000000ee',
    channelId: CHANNEL,
    uploaderId: USER,
    name: 'notes.txt',
    size: 5,
    mime: 'text/plain',
    status: 'READY',
    createdAt: '2026-12-10T10:00:00.000Z',
  };
  server.use(
    http.post('*/api/files/upload-url', () =>
      HttpResponse.json(
        {
          file: { ...file, status: 'PENDING' },
          uploadUrl: 'https://files.example.test/bucket/key',
          uploadHeaders: { 'Content-Type': 'text/plain' },
          expiresAt: '2099-12-10T10:05:00.000Z',
        },
        { status: 201 },
      ),
    ),
    http.options('https://files.example.test/*', () => new HttpResponse(null, { headers: CORS })),
    http.put(
      'https://files.example.test/bucket/key',
      () => new HttpResponse(null, { headers: CORS }),
    ),
    http.post(`*/api/files/${file.id}/complete`, () => HttpResponse.json(file)),
  );
}

async function addFile(user: User) {
  await user.upload(
    screen.getByTestId('composer-file-input'),
    new File(['hello'], 'notes.txt', { type: 'text/plain' }),
  );
  await screen.findByText('Uploaded');
}

/** Types a text and schedules it; the server stores it or not, the answer and the check are lost. */
async function leaveInDoubt(
  user: User,
  api: ReturnType<typeof fakeServer>,
  toasts: ReturnType<typeof spyOnToasts>,
  { stored }: { stored: boolean },
  text = 'Helo later',
) {
  api.next.push(stored ? 'storedAndLost' : 'lost');
  api.list = () => HttpResponse.error();
  await user.type(field(), 'Helo later');
  await pickTime(user);
  await waitFor(() => {
    expect(toasts.titles()).toEqual(['Could not confirm that the message is scheduled']);
  });
  expect(field()).toHaveValue(text);
  api.list = undefined;
}

/** Lets answers that are on the way settle. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)));

beforeEach(() => {
  resetComposerDrafts();
});

describe('a scheduled message whose answer was lost (UL-1039)', () => {
  it('asks the scheduled list, says it is there and clears the field', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    api.next.push('storedAndLost');
    await user.type(field(), 'Hello later');
    await pickTime(user);

    await waitFor(() => {
      expect(field()).toHaveValue('');
    });
    expect(toasts.titles()).toEqual([expect.stringMatching(/^Already scheduled for /)]);

    // The next message is another one.
    await user.type(field(), 'Next');
    await pickTime(user);
    await waitFor(() => {
      expect(api.rows.size).toBe(2);
    });
  });

  it('(a) keeps the key through a channel change', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    const { rerender } = renderWithApi(composer());
    await leaveInDoubt(user, api, toasts, { stored: true });

    rerender(composer(OTHER_CHANNEL));
    expect(field()).toHaveValue('');
    rerender(composer());
    expect(field()).toHaveValue('Helo later');
    await pickTime(user, /Tomorrow/);

    await waitFor(() => {
      expect(field()).toHaveValue('');
    });
    expect(api.rows.size).toBe(1);
    // The time the server has, not the one picked now.
    expect(toasts.last()?.title).toMatch(/^Already scheduled for /);
  });

  it('(b) schedules no second one when a typo is corrected, and keeps the new text', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    await leaveInDoubt(user, api, toasts, { stored: true });

    await user.clear(field());
    await user.type(field(), 'Hello later');
    await pickTime(user);

    await waitFor(() => {
      expect(toasts.last()?.title).toMatch(/^Already scheduled for /);
    });
    expect(toasts.last()?.description).toMatch(/^What is in the field now is different/);
    expect(field()).toHaveValue('Hello later');
    expect(api.only().body).toBe('Helo later');
  });

  it('(b) schedules the corrected text when the first request stored nothing', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    await leaveInDoubt(user, api, toasts, { stored: false });

    await user.type(field(), '!');
    await pickTime(user);

    await waitFor(() => {
      expect(field()).toHaveValue('');
    });
    expect(api.only()).toMatchObject({
      body: 'Helo later!',
      clientMsgId: api.posts[0]?.clientMsgId,
    });
    expect(toasts.last()?.title).toMatch(/^The message will be sent /);
  });

  it('(c) sends nothing when the message is scheduled, and says so', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    await leaveInDoubt(user, api, toasts, { stored: true });

    await user.click(sendButton());

    await waitFor(() => {
      expect(field()).toHaveValue('');
    });
    expect(toasts.last()?.title).toMatch(/^Already scheduled for /);
    await settle();
    expect(api.sends).toEqual([]);
    expect(api.rows.size).toBe(1);
  });

  it('(c) sends the same message under the same key when nothing is scheduled yet', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    await leaveInDoubt(user, api, toasts, { stored: false });

    await user.type(field(), '{Enter}');
    await waitFor(() => {
      expect(api.sends).toHaveLength(1);
    });
    expect(api.sends[0]).toMatchObject({
      body: 'Helo later',
      clientMsgId: api.posts[0]?.clientMsgId,
    });
    expect(field()).toHaveValue('');

    // The next message has a key of its own and asks nothing.
    await user.type(field(), 'Next{Enter}');
    await waitFor(() => {
      expect(api.sends).toHaveLength(2);
    });
    expect(api.posts).toHaveLength(2);

    // The first request arrives after all: it adds nothing.
    api.arriveLate();
    api.timeComes();
    expect(api.published()).toEqual(['Helo later', 'Next']);
  });

  it('(c) asks before it sends a changed text, and never shares the key with it', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    await leaveInDoubt(user, api, toasts, { stored: false });

    await user.type(field(), '!{Enter}');
    const dialog = await screen.findByRole('dialog', { name: 'Send this one anyway?' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(field()).toHaveValue('Helo later!');
    expect(api.sends).toEqual([]);

    await user.click(sendButton());
    await user.click(await screen.findByRole('button', { name: 'Send anyway' }));
    await waitFor(() => {
      expect(api.sends).toHaveLength(1);
    });
    expect(api.sends[0]?.body).toBe('Helo later!');
    expect(api.sends[0]?.clientMsgId).not.toBe(api.posts[0]?.clientMsgId);
    expect(field()).toHaveValue('');

    // Told once: other messages go out without a question.
    const asked = api.posts.length;
    await user.type(field(), 'Next{Enter}');
    await waitFor(() => {
      expect(api.sends).toHaveLength(2);
    });
    expect(api.posts).toHaveLength(asked);

    // The earlier text itself is still in doubt: it is asked about, and does not go out twice.
    api.arriveLate();
    await user.type(field(), 'Helo later{Enter}');
    await waitFor(() => {
      expect(toasts.last()?.title).toMatch(/^Already scheduled for /);
    });
    api.timeComes();
    expect(api.published()).toEqual(['Helo later!', 'Next', 'Helo later']);
  });

  it('asks when a file came to the same text: the scheduled message has none', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    acceptUploads();
    const user = userEvent.setup();
    renderWithApi(composer());
    await leaveInDoubt(user, api, toasts, { stored: false });
    await addFile(user);
    await user.click(sendButton());
    await user.click(await screen.findByRole('button', { name: 'Send anyway' }));
    await waitFor(() => {
      expect(api.sends).toHaveLength(1);
    });
    expect(api.sends[0]?.attachmentIds).toHaveLength(1);
    expect(api.sends[0]?.clientMsgId).not.toBe(api.posts[0]?.clientMsgId);
  });

  it('asks when two texts were requested under the key: either may be the stored one', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    await leaveInDoubt(user, api, toasts, { stored: false });
    api.next.push('lost');
    await user.type(field(), '!');
    await pickTime(user);
    await waitFor(() => {
      expect(toasts.titles()).toHaveLength(2);
    });
    await user.click(sendButton());
    expect(await screen.findByRole('dialog', { name: 'Send this one anyway?' })).toBeVisible();
    expect(api.sends).toEqual([]);
  });

  it('keeps the doubt in the outgoing row when the send is refused', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    await leaveInDoubt(user, api, toasts, { stored: false });
    server.use(
      http.post(`*/api/channels/${CHANNEL}/messages`, () => refusal(429, 'request.rate_limited')),
    );
    await user.click(sendButton());
    const { clientMsgId = '' } = api.posts[0] ?? {};
    await waitFor(() => {
      expect(getPendingChannelSend(CHANNEL, clientMsgId)).toMatchObject({
        status: 'failed',
        uncertain: true,
        failure: { outcomeUnknown: true },
      });
    });
  });

  it.each(['Send', 'Schedule'])(
    'says that it was sent already when its time has come (%s)',
    async (action) => {
      const api = fakeServer();
      const toasts = spyOnToasts();
      const user = userEvent.setup();
      renderWithApi(composer());
      await leaveInDoubt(user, api, toasts, { stored: true });
      const row = api.only();
      api.rows.set(row.clientMsgId, { ...row, status: 'sent' });

      if (action === 'Send') await user.click(sendButton());
      else await pickTime(user);

      await waitFor(() => {
        expect(toasts.last()?.title).toBe('This message has already been sent');
      });
      expect(field()).toHaveValue('');
      await settle();
      expect(api.sends).toEqual([]);
      expect(api.rows.size).toBe(1);
    },
  );

  it('says that it could not be sent at its time, with the reason', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    api.next.push('storedAndLost');
    api.list = () =>
      HttpResponse.json({
        scheduledMessages: [
          { ...api.only(), status: 'failed', failureCode: 'message.send_forbidden' },
        ],
      });
    await user.type(field(), 'Hello later');
    await pickTime(user);

    await waitFor(() => {
      expect(toasts.last()?.title).toBe('The scheduled message was not sent');
    });
    expect(toasts.last()?.palette).toBe('danger');
    expect(field()).toHaveValue('');
    expect(toasts.last()?.description).toBe(
      'You cannot send messages to this channel. The text is under “Scheduled”.',
    );
  });

  it.each([
    [403, 'message.send_forbidden', /^You cannot send messages to this channel\. It may already/],
    [429, 'request.rate_limited', /^You are going too fast.* It may already/],
    [500, 'server.internal', /^It may already/],
  ])(
    'neither sends nor promises when the question before Send fails (%i)',
    async (status, code, text) => {
      const api = fakeServer();
      const toasts = spyOnToasts();
      const user = userEvent.setup();
      renderWithApi(composer());
      await leaveInDoubt(user, api, toasts, { stored: true });
      api.next.push(() => refusal(status, code));

      await user.click(sendButton());
      await waitFor(() => {
        expect(toasts.last()?.title).toBe('The message was not sent');
      });
      expect(toasts.last()?.description).toMatch(text);
      await settle();
      expect(field()).toHaveValue('Helo later');
      expect(api.sends).toEqual([]);
      expect(api.posts).toHaveLength(2);

      // The doubt is still there: the next press asks again.
      await user.click(sendButton());
      await waitFor(() => {
        expect(field()).toHaveValue('');
      });
      expect(api.sends).toEqual([]);
    },
  );

  it('keeps the key when a repeat is refused before the server looked at it', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    await leaveInDoubt(user, api, toasts, { stored: true });
    api.list = () => HttpResponse.error();
    api.next.push(() => refusal(429, 'request.rate_limited'));
    await pickTime(user);
    await waitFor(() => {
      expect(toasts.titles()).toHaveLength(2);
    });
    expect(toasts.last()?.title).toBe('Could not confirm that the message is scheduled');

    await pickTime(user);
    await waitFor(() => {
      expect(field()).toHaveValue('');
    });
    expect(api.rows.size).toBe(1);
  });

  it.each([
    [403, 'message.send_forbidden'],
    [429, 'request.rate_limited'],
  ])('has no doubt after a plain refusal (%i): Send just sends', async (status, code) => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    api.next.push(() => refusal(status, code));
    await user.type(field(), 'Hello');
    await pickTime(user);
    await waitFor(() => {
      expect(toasts.titles()).toEqual(['Could not schedule the message']);
    });

    await user.click(sendButton());
    await waitFor(() => {
      expect(api.sends).toHaveLength(1);
    });
    expect(api.posts).toHaveLength(1);
    expect(api.sends[0]?.clientMsgId).not.toBe(api.posts[0]?.clientMsgId);
  });

  it('ends the doubt when the key is taken in another channel', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    await leaveInDoubt(user, api, toasts, { stored: false });
    api.next.push(() => refusal(409, 'message.client_msg_id_reused'));
    await pickTime(user);
    await waitFor(() => {
      expect(toasts.last()?.title).toBe('Could not schedule the message');
    });

    await user.click(sendButton());
    await waitFor(() => {
      expect(api.sends).toHaveLength(1);
    });
    expect(api.posts).toHaveLength(2);
  });

  it('keeps the key when a repeat is refused for its time: the first may still arrive', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    await leaveInDoubt(user, api, toasts, { stored: false });
    api.next.push(() => refusal(400, 'scheduled_message.send_at_invalid'));
    await pickTime(user);
    await waitFor(() => {
      expect(toasts.titles()).toHaveLength(2);
    });
    expect(toasts.last()?.title).toBe('Could not confirm that the message is scheduled');

    api.arriveLate();
    await pickTime(user);
    await waitFor(() => {
      expect(field()).toHaveValue('');
    });
    expect(api.rows.size).toBe(1);
  });

  it('compares the stored message with the field as it is when the answer comes', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    await leaveInDoubt(user, api, toasts, { stored: true });
    const held = holdAnswer(() => HttpResponse.json(api.only(), { status: 201 }));
    api.next.push(held.handler);
    await user.type(field(), '!');
    await pickTime(user);
    await held.asked;
    await user.type(field(), '{Backspace}');
    held.answer();
    await waitFor(() => {
      expect(field()).toHaveValue('');
    });
    expect(toasts.last()?.description).toBeUndefined();
  });

  it('keeps the text when a file was added to it meanwhile', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    api.next.push('storedAndLost');
    const held = holdAnswer(() => HttpResponse.json({ scheduledMessages: [api.only()] }));
    api.list = held.handler;
    await user.type(field(), 'Hello');
    await pickTime(user);
    await held.asked;
    const file = new File(['x'], 'huge.bin');
    Object.defineProperty(file, 'size', { value: 25 * 1024 * 1024 + 1 });
    await user.upload(screen.getByTestId('composer-file-input'), file);
    held.answer();
    await waitFor(() => {
      expect(toasts.last()?.title).toMatch(/^Already scheduled for /);
    });
    expect(toasts.last()?.description).toMatch(/^What is in the field now is different/);
    expect(field()).toHaveValue('Hello');
  });

  it.each([
    ['a new composer', true, true],
    ['the same composer', false, true],
    ['a new composer', true, false],
    ['the same composer', false, false],
  ])(
    'compares with the draft of the channel after leaving and coming back (%s, remounted: %s, file: %s)',
    async (_name, remounted, withFile) => {
      const api = fakeServer();
      const toasts = spyOnToasts();
      const user = userEvent.setup();
      const shown = (channelId: string) => (
        <MessageComposer
          key={remounted ? channelId : 'one'}
          channelId={channelId}
          channelName="general"
          isArchived={false}
        />
      );
      const { rerender } = renderWithApi(shown(CHANNEL));
      api.next.push('storedAndLost');
      const held = holdAnswer(() => HttpResponse.json({ scheduledMessages: [api.only()] }));
      api.list = held.handler;
      await user.type(field(), 'Hello');
      await pickTime(user);
      await held.asked;
      rerender(shown(OTHER_CHANNEL));
      rerender(shown(CHANNEL));
      if (withFile) {
        const file = new File(['x'], 'huge.bin');
        Object.defineProperty(file, 'size', { value: 25 * 1024 * 1024 + 1 });
        await user.upload(screen.getByTestId('composer-file-input'), file);
      }
      held.answer();
      await waitFor(() => {
        expect(toasts.last()?.title).toMatch(/^Already scheduled for /);
      });
      expect(field()).toHaveValue(withFile ? 'Hello' : '');
    },
  );

  it('is not held back by a file that is gone with the composer, or is in another channel', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    const { rerender } = renderWithApi(composer());
    api.next.push('storedAndLost');
    const held = holdAnswer(() => HttpResponse.json({ scheduledMessages: [api.only()] }));
    api.list = held.handler;
    await user.type(field(), 'Hello');
    await pickTime(user);
    await held.asked;
    const file = new File(['x'], 'huge.bin');
    Object.defineProperty(file, 'size', { value: 25 * 1024 * 1024 + 1 });
    await user.upload(screen.getByTestId('composer-file-input'), file);
    rerender(composer(OTHER_CHANNEL));
    await user.upload(screen.getByTestId('composer-file-input'), file);
    held.answer();
    await waitFor(() => {
      expect(toasts.last()?.title).toMatch(/^Already scheduled for /);
    });
    rerender(composer());
    expect(field()).toHaveValue('');
  });

  it('says that the service is unavailable when the token cannot be refreshed', async () => {
    startTestSession();
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    await leaveInDoubt(user, api, toasts, { stored: false });
    setRefreshHandler(() => Promise.resolve('unavailable'));
    api.next.push(() => refusal(401, 'auth.unauthorized'));
    await user.click(sendButton());
    await waitFor(() => {
      expect(toasts.last()?.title).toBe('The message was not sent');
    });
    expect(toasts.last()?.description).toMatch(/^The service is temporarily unavailable/);
  });

  it('sends nothing when a picked mention became plain text while it asked', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    act(() => {
      setChannelMentions(CHANNEL, [{ label: 'Helo', userId: USER }]);
      setChannelDraft(CHANNEL, '@Helo ');
    });
    await leaveInDoubt(user, api, toasts, { stored: false }, '@Helo Helo later');
    expect(api.posts[0]?.body).toBe(`<@${USER}> Helo later`);
    const held = holdAnswer(() => refusal(400, 'scheduled_message.send_at_invalid'));
    api.next.push(held.handler);
    await user.click(sendButton());
    await held.asked;
    act(() => {
      setChannelMentions(CHANNEL, []);
    });
    held.answer();
    await waitFor(() => {
      expect(toasts.last()?.description).toMatch(/^The message or the channel changed/);
    });
    await settle();
    expect(api.sends).toEqual([]);
  });

  it('clears only the scheduled text, not what was typed after it', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    api.next.push('storedAndLost');
    const held = holdAnswer(() => HttpResponse.json({ scheduledMessages: [api.only()] }));
    api.list = held.handler;
    await user.type(field(), 'Hello');
    await pickTime(user);
    await waitFor(() => {
      expect(api.listReads).toBeGreaterThan(0);
    });
    await user.type(field(), ' and more');
    held.answer();

    await waitFor(() => {
      expect(toasts.last()?.title).toMatch(/^Already scheduled for /);
    });
    expect(toasts.last()?.description).toMatch(/^What is in the field now is different/);
    expect(field()).toHaveValue('Hello and more');
  });

  it('sends nothing while the schedule request runs, also after leaving and coming back', async () => {
    const api = fakeServer();
    const user = userEvent.setup();
    const held = holdAnswer(() => HttpResponse.error());
    api.next.push(held.handler);
    const { rerender } = renderWithApi(composer());
    await user.type(field(), 'Hello');
    await pickTime(user);
    await waitFor(() => {
      expect(api.posts).toHaveLength(1);
    });
    await user.type(field(), '{Enter}');
    rerender(composer(OTHER_CHANNEL));
    rerender(composer());
    await user.type(field(), '{Enter}');
    await pickTime(user);
    await settle();

    expect(field()).toHaveValue('Hello');
    expect(field()).toHaveAccessibleDescription('The message is being scheduled');
    expect(api.sends).toEqual([]);
    expect(api.posts).toHaveLength(1);
    held.answer();
    await waitFor(() => {
      expect(field()).not.toHaveAccessibleDescription();
    });
  });

  it('asks once for a double click, and sends nothing if the text changed meanwhile', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    await leaveInDoubt(user, api, toasts, { stored: false });
    const held = holdAnswer(() => refusal(400, 'scheduled_message.send_at_invalid'));
    api.next.push(held.handler);

    await user.dblClick(sendButton());
    await waitFor(() => {
      expect(api.posts).toHaveLength(2);
    });
    await user.type(field(), ' now');
    held.answer();
    await waitFor(() => {
      expect(toasts.last()?.title).toBe('The message was not sent');
    });
    await settle();
    expect(field()).toHaveValue('Helo later now');
    expect(api.sends).toEqual([]);
    expect(api.posts).toHaveLength(2);

    await user.click(sendButton());
    expect(await screen.findByRole('dialog', { name: 'Send this one anyway?' })).toBeVisible();
  });

  it('sends nothing if a file was added while it asked, and keeps the file', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    acceptUploads();
    const user = userEvent.setup();
    renderWithApi(composer());
    await leaveInDoubt(user, api, toasts, { stored: false });
    const held = holdAnswer(() => refusal(400, 'scheduled_message.send_at_invalid'));
    api.next.push(held.handler);
    await user.click(sendButton());
    await held.asked;
    await addFile(user);
    held.answer();

    await waitFor(() => {
      expect(toasts.last()?.title).toBe('The message was not sent');
    });
    await settle();
    expect(api.sends).toEqual([]);
    expect(screen.getByText('notes.txt')).toBeInTheDocument();
  });

  it('sends nothing from a channel that was left while it asked, and keeps the text', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    const { rerender } = renderWithApi(composer());
    await leaveInDoubt(user, api, toasts, { stored: false });
    const held = holdAnswer(() => refusal(400, 'scheduled_message.send_at_invalid'));
    api.next.push(held.handler);
    await user.click(sendButton());
    await held.asked;
    expect(field()).toHaveAccessibleDescription(
      'Checking whether the message is already scheduled',
    );
    rerender(composer(OTHER_CHANNEL));
    held.answer();

    await waitFor(() => {
      expect(toasts.last()?.title).toBe('The message was not sent');
    });
    expect(toasts.last()?.description).toMatch(/^You left the channel/);
    await settle();
    expect(api.sends).toEqual([]);
    rerender(composer());
    expect(field()).toHaveValue('Helo later');
  });

  it('sends nothing into another channel with the same text when the composer stays mounted', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const sentElsewhere = vi.fn();
    server.use(
      http.post(`*/api/channels/${OTHER_CHANNEL}/messages`, () => {
        sentElsewhere();
        return HttpResponse.error();
      }),
    );
    const mounted = (channelId: string) => (
      <MessageComposer channelId={channelId} channelName="general" isArchived={false} />
    );
    const user = userEvent.setup();
    const { rerender } = renderWithApi(mounted(CHANNEL));
    await leaveInDoubt(user, api, toasts, { stored: false });
    const held = holdAnswer(() => refusal(400, 'scheduled_message.send_at_invalid'));
    api.next.push(held.handler);
    await user.click(sendButton());
    await held.asked;
    act(() => {
      setChannelDraft(OTHER_CHANNEL, 'Helo later');
    });
    rerender(mounted(OTHER_CHANNEL));
    held.answer();

    await waitFor(() => {
      expect(toasts.last()?.description).toMatch(/^You left the channel/);
    });
    await settle();
    expect(sentElsewhere).not.toHaveBeenCalled();
    expect(api.sends).toEqual([]);
    expect(field()).toHaveValue('Helo later');
  });

  it('sends nothing after leaving and coming back while it asked', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const mounted = (channelId: string) => (
      <MessageComposer channelId={channelId} channelName="general" isArchived={false} />
    );
    const user = userEvent.setup();
    const { rerender } = renderWithApi(mounted(CHANNEL));
    await leaveInDoubt(user, api, toasts, { stored: false });
    const held = holdAnswer(() => refusal(400, 'scheduled_message.send_at_invalid'));
    api.next.push(held.handler);
    await user.click(sendButton());
    await held.asked;
    rerender(mounted(OTHER_CHANNEL));
    rerender(mounted(CHANNEL));
    held.answer();
    await waitFor(() => {
      expect(toasts.last()?.description).toMatch(/^You left the channel/);
    });
    await settle();
    expect(api.sends).toEqual([]);
    expect(field()).toHaveValue('Helo later');
  });

  it('reads the list once after a lost answer, and not again by itself', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    await leaveInDoubt(user, api, toasts, { stored: true });
    await settle();
    expect(api.listReads).toBe(1);
  });

  it('schedules nothing while offline, and nothing goes out later', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    onTestFinished(() => {
      onLine.mockRestore();
    });
    const user = userEvent.setup();
    renderWithApi(composer());
    await user.type(field(), 'Hello');
    await pickTime(user);
    await waitFor(() => {
      expect(toasts.titles()).toEqual(['Could not schedule the message']);
    });
    expect(toasts.last()?.description).toBe('You are offline.');
    onLine.mockReturnValue(true);
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    await settle();
    expect(api.posts).toEqual([]);
    expect(field()).toHaveValue('Hello');
  });

  it('forgets the doubt at sign-out: the next account asks nothing and gets its own key', async () => {
    startTestSession();
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    await leaveInDoubt(user, api, toasts, { stored: true });

    await act(() => signOut());
    act(() => {
      startTestSession();
      setChannelDraft(CHANNEL, 'Helo later');
    });
    await user.click(sendButton());

    await waitFor(() => {
      expect(api.sends).toHaveLength(1);
    });
    expect(api.posts).toHaveLength(1);
    expect(api.sends[0]?.clientMsgId).not.toBe(api.posts[0]?.clientMsgId);
  });

  it('forgets the doubt together with the text when the server ends the session', async () => {
    startTestSession();
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    await leaveInDoubt(user, api, toasts, { stored: true });

    // The refresh was refused, and the same person signs in again.
    act(() => {
      sessionStore.setState({ accessToken: undefined });
    });
    expect(field()).toHaveValue('');
    act(startTestSession);
    expect(field()).toHaveValue('');
    expect(getScheduleAttempt(CHANNEL)).toBeUndefined();
  });

  it.each([
    ['Send', 'The message was not sent', 5_000],
    ['Schedule', 'Could not confirm that the message is scheduled', 35_000],
  ])(
    'ends %s in time when a token refresh waits for another tab, and keeps text and doubt',
    async (action, title, limit) => {
      startTestSession();
      const api = fakeServer();
      const toasts = spyOnToasts();
      vi.useFakeTimers({ shouldAdvanceTime: true });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderWithApi(composer());
      await leaveInDoubt(user, api, toasts, { stored: false });
      const waiting: ((result: 'refreshed') => void)[] = [];
      setRefreshHandler(
        () =>
          new Promise((resolve) => {
            waiting.push(resolve);
          }),
      );
      api.next.push(() => refusal(401, 'auth.unauthorized'));
      api.list = () => refusal(401, 'auth.unauthorized');
      const said = toasts.titles().length;
      if (action === 'Send') await user.click(sendButton());
      else await pickTime(user);
      await waitFor(() => {
        expect(api.posts).toHaveLength(2);
      });
      expect(getScheduleAttempt(CHANNEL)?.busy).not.toBe(false);
      await act(() => vi.advanceTimersByTimeAsync(limit + 1_000));

      expect(toasts.titles().slice(said)).toEqual([title]);
      expect(field()).toHaveValue('Helo later');
      expect(getScheduleAttempt(CHANNEL)).toMatchObject({
        clientMsgId: api.posts[0]?.clientMsgId,
        busy: false,
      });
      // The other tab is done at last: no abandoned request goes out after all.
      expect(waiting).toHaveLength(action === 'Send' ? 1 : 2);
      for (const refreshed of waiting) refreshed('refreshed');
      await settle();
      expect(api.posts).toHaveLength(2);
      await user.click(sendButton());
      await waitFor(() => {
        expect(api.sends).toHaveLength(1);
      });
      expect(api.sends[0]?.clientMsgId).toBe(api.posts[0]?.clientMsgId);
    },
  );

  it.each([
    ['the list check', 'list', 200],
    ['the question before Send, stored', 'question', 201],
    ['the question before Send, not stored', 'question', 400],
    ['the question before Send, no clear answer', 'question', 500],
  ])('says and changes nothing after a sign-out during %s', async (_name, stage, status) => {
    startTestSession();
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    if (stage === 'question') await leaveInDoubt(user, api, toasts, { stored: true });
    const before = toasts.titles().length;
    const held = holdAnswer(() => {
      if (status === 200) return HttpResponse.json({ scheduledMessages: [api.only()] });
      if (status === 201) return HttpResponse.json(api.only(), { status });
      return refusal(status, status === 400 ? 'scheduled_message.send_at_invalid' : 'x');
    });
    if (stage === 'question') {
      api.next.push(held.handler);
      await user.click(sendButton());
    } else {
      api.next.push('storedAndLost');
      api.list = held.handler;
      await user.type(field(), 'Helo later');
      await pickTime(user);
    }
    await held.asked;
    await act(() => signOut());
    act(() => {
      startTestSession();
      setChannelDraft(CHANNEL, 'Helo later');
    });
    const { posts } = api;
    const asked = posts.length;
    held.answer();
    await settle();

    expect(toasts.titles()).toHaveLength(before);
    expect(field()).toHaveValue('Helo later');
    expect(api.sends).toEqual([]);
    // Nothing of the earlier account's try is left: this Send asks nothing.
    await user.click(sendButton());
    await waitFor(() => {
      expect(api.sends).toHaveLength(1);
    });
    expect(posts).toHaveLength(asked);
  });

  it('does not check or speak for a session that ended before the answer was lost', async () => {
    startTestSession();
    const api = fakeServer();
    const toasts = spyOnToasts();
    const held = holdAnswer(() => HttpResponse.error());
    api.next.push(held.handler);
    const user = userEvent.setup();
    renderWithApi(composer());
    await user.type(field(), 'Hello');
    await pickTime(user);
    await waitFor(() => {
      expect(api.posts).toHaveLength(1);
    });
    await act(() => signOut());
    held.answer();
    await settle();
    expect(toasts.titles()).toEqual([]);
    expect(api.listReads).toBe(0);
  });

  describe('the question before another text is sent', () => {
    /** The composer inside a page, as in the app: it stays mounted when the channel changes. */
    const page = (channelId = CHANNEL, isArchived = false) => (
      <main>
        <h1>general</h1>
        <MessageComposer channelId={channelId} channelName="general" isArchived={isArchived} />
      </main>
    );
    const question = () => screen.queryByRole('dialog', { name: 'Send this one anyway?' });

    async function openQuestion(text = 'Something else') {
      const api = fakeServer();
      const toasts = spyOnToasts();
      const user = userEvent.setup();
      const { rerender } = renderWithApi(page());
      await leaveInDoubt(user, api, toasts, { stored: false });
      await user.clear(field());
      await user.type(field(), `${text}{Enter}`);
      await screen.findByRole('dialog', { name: 'Send this one anyway?' });
      return { api, user, rerender };
    }

    const press = (name: string) => (user: User) =>
      user.click(screen.getByRole('button', { name }));
    it.each<[string, (user: User) => Promise<void>]>([
      ['Escape', (user) => user.keyboard('{Escape}')],
      ['Cancel', press('Cancel')],
      ['the close button', press('Close')],
      ['Send anyway', press('Send anyway')],
    ])('gives the focus to the field when closed with %s', async (_name, close) => {
      const { user } = await openQuestion();
      expect(field()).not.toHaveFocus();
      await close(user);
      await waitFor(() => {
        expect(question()).toBeNull();
      });
      await settle();
      expect(field()).toHaveFocus();
    });

    it('gives the focus to the page heading when the channel was archived meanwhile', async () => {
      const { user, rerender } = await openQuestion();
      rerender(page(CHANNEL, true));
      await user.keyboard('{Escape}');
      await settle();
      expect(screen.getByRole('heading', { name: 'general' })).toHaveFocus();
    });

    it.each([
      ['heading', <h1 key="gone">Not found</h1>],
      ['main', <p key="gone">Not found</p>],
    ])(
      'gives the focus to the %s of the page that replaced the composer',
      async (role, content) => {
        const { rerender } = await openQuestion();
        rerender(<main>{content}</main>);
        await settle();
        expect(screen.getByRole(role)).toHaveFocus();
      },
    );

    it('leaves the focus where the next page has put it', async () => {
      const { rerender } = await openQuestion();
      rerender(
        <main>
          <h1>Search</h1>
          <input aria-label="Query" autoFocus />
        </main>,
      );
      await settle();
      expect(screen.getByLabelText('Query')).toHaveFocus();
    });

    it('does not come back with the channel after it was left', async () => {
      const { rerender } = await openQuestion();
      rerender(page(OTHER_CHANNEL));
      await waitFor(() => {
        expect(question()).toBeNull();
      });
      rerender(page());
      await settle();
      expect(question()).toBeNull();
      expect(field()).toHaveValue('Something else');
    });

    it('names the text that may still go out and its time', async () => {
      const { api } = await openQuestion();
      const time = new Intl.DateTimeFormat('en', { hour: 'numeric', minute: '2-digit' }).format(
        new Date(api.posts[0]?.sendAt ?? ''),
      );
      expect(question()).toHaveTextContent(
        /A message you tried to schedule may still go out .*: “Helo later”/,
      );
      expect(question()?.textContent.replace(/\s/g, ' ')).toContain(time.replace(/\s/g, ' '));
    });

    it('names no time when every requested time has passed', async () => {
      const api = fakeServer();
      const toasts = spyOnToasts();
      const user = userEvent.setup();
      renderWithApi(page());
      await leaveInDoubt(user, api, toasts, { stored: false });
      const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 60 * 60 * 1000);
      onTestFinished(() => {
        now.mockRestore();
      });
      await user.type(field(), '!{Enter}');
      await screen.findByRole('dialog', { name: 'Send this one anyway?' });
      expect(question()).toHaveTextContent('may still go out: “Helo later”');
    });

    it('names the other text when the present one was requested too, with names, not ids', async () => {
      const api = fakeServer();
      const toasts = spyOnToasts();
      const user = userEvent.setup();
      renderWithApi(page());
      act(() => {
        setChannelDraft(CHANNEL, 'Hi @Ada ');
        setChannelMentions(CHANNEL, [{ label: 'Ada', userId: USER }]);
      });
      api.list = () => HttpResponse.error();
      for (const text of ['', 'again']) {
        api.next.push('lost');
        if (text) await user.type(field(), text);
        const said = toasts.titles().length;
        await pickTime(user);
        await waitFor(() => {
          expect(toasts.titles()).toHaveLength(said + 1);
        });
      }
      await user.type(field(), '{Enter}');
      await screen.findByRole('dialog', { name: 'Send this one anyway?' });
      expect(question()).toHaveTextContent('“Hi @Ada”');
    });

    it('names a text whose time has passed only when there is no other', () => {
      const past = { body: 'past', text: 'past', sendAt: '2020-01-01T00:00:00.000Z' };
      const ahead = { body: 'ahead', text: 'ahead', sendAt: '2099-01-01T00:00:00.000Z' };
      const attempt = { clientMsgId: 'key', busy: false } as const;
      const name = (...requests: (typeof past)[]) => requestToName({ ...attempt, requests }, 'new');
      expect(name(ahead, past)).toEqual({ named: ahead, others: 0 });
      expect(name(past)).toEqual({ named: past, others: 0 });
    });

    it('counts every other version that may go out: another text or another time', () => {
      const first = { body: 'a', text: 'a', sendAt: '2099-01-01T10:00:00.000Z' };
      const again = { ...first, sendAt: '2099-01-01T10:00:30.000Z' };
      const later = { ...first, sendAt: '2099-01-01T11:00:00.000Z' };
      const other = { ...first, body: 'b', text: 'b' };
      const attempt = { clientMsgId: 'key', busy: false } as const;
      const others = (...requests: (typeof first)[]) =>
        requestToName({ ...attempt, requests }, 'new').others;
      // The author sees minutes: a repeat within one is no other version.
      expect(others(first, again)).toBe(0);
      expect(others(first, later)).toBe(1);
      expect(others(first, later, other)).toBe(2);
    });

    it('does not name one of two different texts as the only one', async () => {
      const { api, user } = await openQuestion('Second');
      expect(question()).not.toHaveTextContent('other version');
      await user.keyboard('{Escape}');
      api.next.push('lost');
      api.list = () => HttpResponse.error();
      await pickTime(user);
      await waitFor(() => {
        expect(getScheduleAttempt(CHANNEL)?.requests).toHaveLength(2);
        expect(getScheduleAttempt(CHANNEL)?.busy).toBe(false);
      });
      await user.clear(field());
      await user.type(field(), 'Third{Enter}');
      await screen.findByRole('dialog', { name: 'Send this one anyway?' });
      expect(question()).toHaveTextContent('“Second”');
      expect(question()).toHaveTextContent('One other version may go out instead.');
    });
  });

  describe('a scheduled message whose key is in the channel already', () => {
    const clientMsgId = '019a8f00-0000-7000-8000-0000000000dd';
    const note = () => screen.queryByText('Already in the channel');

    async function openPanel() {
      const api = fakeServer();
      server.use(
        http.get('*/api/auth/me', () =>
          HttpResponse.json({
            id: USER,
            name: 'Ada',
            email: 'ada@example.com',
            emailVerified: true,
          }),
        ),
      );
      api.rows.set(clientMsgId, {
        id: '019a8f00-0000-7000-8000-0000000000aa',
        channelId: CHANNEL,
        clientMsgId,
        body: 'Late',
        sendAt: '2099-12-11T06:00:00.000Z',
        status: 'pending',
        failureCode: null,
        createdAt: '2026-12-10T18:00:00.000Z',
      });
      const user = userEvent.setup();
      const { queryClient } = renderWithApi(
        <ScheduledMessagesPanel workspaceSlug="acme" channelId={CHANNEL} />,
      );
      await user.click(await screen.findByRole('button', { name: /1 scheduled/ }));
      const showMessageOf = (authorId: string) => {
        act(() => {
          queryClient.setQueryData(messagesQueryKey(CHANNEL), {
            pages: [{ messages: [{ clientMsgId, authorId, body: 'Late' }], hasMore: false }],
            pageParams: [null],
          });
        });
      };
      const showNothing = () => {
        act(() => {
          queryClient.setQueryData(messagesQueryKey(CHANNEL), {
            pages: [{ messages: [], hasMore: false }],
            pageParams: [null],
          });
        });
      };
      const readAgain = () =>
        act(() =>
          queryClient.invalidateQueries({
            queryKey: getScheduledMessagesListQueryKey({ channelId: CHANNEL }),
          }),
        );
      return { api, user, showMessageOf, showNothing, readAgain };
    }

    it('offers only Delete', async () => {
      const { user, showMessageOf } = await openPanel();
      await user.click(await screen.findByRole('button', { name: 'Edit' }));
      expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
      // Somebody else's message may have the same key.
      showMessageOf('019a8f00-0000-7000-8000-0000000000ff');
      await settle();
      expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
      expect(note()).toBeNull();
      showMessageOf(USER);
      // The open edit cannot be saved any more; its text can be taken along (UL-1040).
      expect(await screen.findByText('Already sent. Your text is here.')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Copy' })).toBeEnabled();
      await user.click(screen.getByRole('button', { name: 'Discard text' }));
      await waitFor(() => {
        expect(note()).toBeInTheDocument();
      });
      for (const name of ['Send now', 'Reschedule', 'Edit']) {
        expect(screen.getByRole('button', { name })).toBeDisabled();
      }
      expect(screen.getByRole('button', { name: 'Delete' })).toBeEnabled();
    });

    it('remembers that it is out when its page leaves the loaded feed, for this session', async () => {
      startTestSession();
      const { user, showMessageOf, showNothing } = await openPanel();
      await user.click(screen.getByRole('button', { name: 'Close' }));
      showMessageOf(USER);
      showNothing();
      await user.click(await screen.findByRole('button', { name: /1 scheduled/ }));
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Edit' })).toBeDisabled();
      });
      act(() => {
        sessionStore.setState({ accessToken: undefined });
      });
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Edit' })).toBeEnabled();
      });
    });

    it('remembers a bounded number of keys, the latest ones', () => {
      const isKnown = (key: string) => {
        const { result, unmount } = renderHook(() => useIsKeyPublished(CHANNEL, key));
        unmount();
        return result.current;
      };
      notePublishedKeys(CHANNEL, ['first', 'second']);
      expect(isKnown('first')).toBe(true);
      notePublishedKeys(
        CHANNEL,
        Array.from({ length: 1_999 }, (_, index) => `key-${String(index)}`),
      );
      expect(isKnown('first')).toBe(false);
      expect(isKnown('second')).toBe(true);
    });

    it('lets the time dialog be closed: only its confirm button is off', async () => {
      const { user, showMessageOf } = await openPanel();
      await user.click(await screen.findByRole('button', { name: 'Reschedule' }));
      const dialog = await screen.findByRole('dialog', { name: 'Reschedule message' });
      showMessageOf(USER);
      await waitFor(() => {
        expect(within(dialog).getByRole('button', { name: 'Reschedule' })).toBeDisabled();
      });
      await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByRole('dialog', { name: 'Reschedule message' })).toBeNull();
    });

    it('says nothing about an ordinary one that has just been sent', async () => {
      const { api, showMessageOf } = await openPanel();
      const row = api.only();
      const held = holdAnswer(() => HttpResponse.json({ scheduledMessages: [] }));
      api.list = held.handler;
      // The worker sends it: the message comes first, the list is read after it.
      api.rows.set(clientMsgId, { ...row, status: 'sent' });
      showMessageOf(USER);
      await held.asked;
      await settle();
      expect(screen.getByText('Late')).toBeInTheDocument();
      expect(note()).toBeNull();
      held.answer();
      await waitFor(() => {
        expect(screen.queryByText('Late')).toBeNull();
      });
      expect(note()).toBeNull();
    });

    it('does not believe a list that was asked for before the message came', async () => {
      const { api, showMessageOf, readAgain } = await openPanel();
      const rows = { scheduledMessages: [api.only()] };
      const early = holdAnswer(() => HttpResponse.json(rows));
      const later = holdAnswer(() => HttpResponse.json(rows));
      api.list = early.handler;
      const reading = readAgain();
      await early.asked;
      api.list = later.handler;
      showMessageOf(USER);
      await later.asked;
      early.answer();
      await settle();
      expect(note()).toBeNull();
      later.answer();
      await reading;
      await waitFor(() => {
        expect(note()).toBeInTheDocument();
      });
    });

    it('says nothing after a failed read, and says it after the next good one', async () => {
      const { api, showMessageOf, readAgain } = await openPanel();
      const reads = api.listReads;
      api.list = () => refusal(400, 'validation.failed');
      showMessageOf(USER);
      await waitFor(() => {
        expect(api.listReads).toBeGreaterThan(reads);
      });
      await settle();
      expect(note()).toBeNull();
      api.list = undefined;
      await readAgain();
      await waitFor(() => {
        expect(note()).toBeInTheDocument();
      });
      // One read for the row, one from here: it does not ask again by itself.
      const after = api.listReads;
      await settle();
      expect(api.listReads).toBe(after);
    });

    it('takes the place of the time and moves no button', async () => {
      const { showMessageOf } = await openPanel();
      const time = screen.getByText(/^Sends /);
      const cell = time.parentElement;
      const header = cell?.parentElement;
      const items = header?.childElementCount;
      showMessageOf(USER);
      await waitFor(() => {
        expect(note()).toBeInTheDocument();
      });
      // The time keeps its room, unseen; the note lies in the same grid cell.
      expect(time).toHaveClass('invisible', 'col-start-1', 'row-start-1');
      expect(note()).toHaveClass('col-start-1', 'row-start-1');
      expect(note()?.parentElement).toBe(cell);
      expect(header?.childElementCount).toBe(items);
    });
  });

  describe('whose key went out with another text (UL-1051)', () => {
    const NOT_SENT = 'Not sent: a changed version is already in the channel';

    /**
     * An ordinary send takes the key. Before the server sees it, the first request is stored after
     * all, changed in another tab, and sent.
     */
    async function sendReplaced(during: () => void = () => undefined) {
      const api = fakeServer();
      const toasts = spyOnToasts();
      const user = userEvent.setup();
      const page = renderWithApi(composer());
      act(() => {
        setChannelMentions(CHANNEL, [{ label: 'Ada', userId: USER }]);
        setChannelDraft(CHANNEL, '@Ada ');
      });
      await leaveInDoubt(user, api, toasts, { stored: false }, '@Ada Helo later');
      api.meanwhile = () => {
        if (api.sends.length === 0) return;
        api.arriveLate();
        const row = api.only();
        if (row.status === 'pending') api.rows.set(row.clientMsgId, { ...row, body: 'Changed' });
        api.timeComes();
        during();
      };
      const said = toasts.titles().length;
      await user.click(sendButton());
      const key = api.posts[0]?.clientMsgId ?? '';
      return { api, toasts, user, page, key, news: () => toasts.titles().slice(said) };
    }

    it('gives the text back to the field, with its mentions, and says why', async () => {
      const { api, toasts, user, key, news } = await sendReplaced();
      await waitFor(() => {
        expect(news()).toEqual([NOT_SENT]);
      });
      expect(toasts.last()?.description).toMatch(/Your text is back in the field\.$/);
      expect(field()).toHaveValue('@Ada Helo later');
      expect(getPendingChannelSend(CHANNEL, key)).toBeUndefined();
      expect(api.published()).toEqual(['Changed']);

      // Sent again, it is a message of its own: another key, the mention still encoded.
      await user.click(sendButton());
      await waitFor(() => {
        expect(api.published()).toEqual(['Changed', `<@${USER}> Helo later`]);
      });
    });

    it('leaves what was typed meanwhile alone and keeps the text in the feed', async () => {
      const { toasts, key, news } = await sendReplaced(() => {
        setChannelDraft(CHANNEL, 'Something new');
      });
      await waitFor(() => {
        expect(news()).toEqual([NOT_SENT]);
      });
      expect(toasts.last()?.description).toMatch(/^Your text is still in the feed/);
      expect(field()).toHaveValue('Something new');
      const row = getPendingChannelSend(CHANNEL, key);
      expect(row).toMatchObject({ status: 'failed', draft: { text: '@Ada Helo later' } });
      // Certain: the row can be deleted, not only hidden.
      expect(row?.status === 'failed' && row.failure.outcomeUnknown).toBeFalsy();
      expect(row?.uncertain).toBeUndefined();
    });

    it('does not put the text beside files that were added meanwhile', async () => {
      const { key, news } = await sendReplaced(() => {
        noteDraftFiles(CHANNEL, true);
      });
      await waitFor(() => {
        expect(news()).toEqual([NOT_SENT]);
      });
      expect(field()).toHaveValue('');
      expect(getPendingChannelSend(CHANNEL, key)).toMatchObject({ status: 'failed' });
    });

    it('does nothing for the session that came after it', async () => {
      startTestSession();
      const { news } = await sendReplaced(() => {
        sessionStore.setState({ accessToken: undefined });
        startTestSession();
      });
      await settle();
      expect(news()).toEqual([]);
      expect(field()).toHaveValue('');
    });
  });

  /** Small and repeatable: the seed names a failing order. */
  function random(seed: number) {
    let state = seed;
    return (below: number) => {
      state = (state + 0x6d2b79f5) | 0;
      let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
      mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
      return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
    };
  }

  it.each(Array.from({ length: 30 }, (_, seed) => seed))(
    'loses nothing and doubles nothing in any order of steps and late arrivals (seed %i)',
    async (seed) => {
      const pick = random(seed);
      const api = fakeServer();
      api.meanwhile = () => {
        if (pick(3) === 0) api.arriveLate();
        if (pick(3) === 0) api.timeComes();
      };
      const toasts = spyOnToasts();
      const user = userEvent.setup();
      const { rerender } = renderWithApi(composer());
      /** One message at a time, in one of its wordings; a new one once the field was emptied. */
      let message = 0;
      /** Wordings that left the field. */
      const done: string[] = [];
      const informed = new Set<number>();
      const write = (wording: number) => {
        fireEvent.change(field(), { target: { value: `m${String(message)} v${String(wording)}` } });
      };
      const attempt = async (step: () => Promise<void>) => {
        const before = (field() as HTMLTextAreaElement).value;
        const said = toasts.titles().length;
        await step();
        await settle();
        const anyway = screen.queryByRole('button', { name: 'Send anyway' });
        if (anyway) {
          informed.add(message);
          await user.click(pick(2) ? anyway : screen.getByRole('button', { name: 'Cancel' }));
          await settle();
        }
        if (
          toasts
            .titles()
            .slice(said)
            .some((title) => /^Already scheduled|already been sent/.test(title))
        ) {
          informed.add(message);
        }
        if ((field() as HTMLTextAreaElement).value === '') {
          done.push(before);
          message += 1;
          write(0);
        }
      };

      const schedule = async (fate: number) => {
        const fates = ['lost', 'storedAndLost', 'late'] as const;
        const next = fates[fate];
        if (next) api.next.push(next);
        await attempt(() => pickTime(user));
      };
      write(0);
      await schedule(0);
      for (let step = 0; step < 9; step += 1) {
        const action = pick(10);
        if (action < 3) write(pick(2));
        else if (action === 3) api.arriveLate();
        else if (action === 4) api.timeComes();
        else if (action === 5) {
          rerender(composer(OTHER_CHANNEL));
          rerender(composer());
        } else if (action < 8) await attempt(() => user.type(field(), '{Enter}'));
        else await schedule(pick(4));
      }
      api.arriveLate();
      api.timeComes();

      const published = api.published();
      // Every wording that left the field is in the channel.
      expect(published).toEqual(expect.arrayContaining(done));
      // One message, once. More only if its author was told that an earlier one is (or may be)
      // scheduled, and sent again all the same.
      for (let index = 0; index <= message; index += 1) {
        const copies = published.filter((text) => text.startsWith(`m${String(index)} `));
        if (!informed.has(index)) expect(copies.length).toBeLessThanOrEqual(1);
      }
    },
  );
});

const storedRow = {
  id: '019a8f00-0000-7000-8000-0000000000dd',
  channelId: CHANNEL,
  clientMsgId: '',
  body: '',
  sendAt: '',
  status: 'pending',
  failureCode: null,
  createdAt: '2026-12-10T10:00:00.000Z',
} as const;

describe('an answer after the text was deleted with the channel (UL-1021)', () => {
  const lost = () => HttpResponse.error();
  const past = () => refusal(400, 'scheduled_message.send_at_invalid');

  /** The person has left for good: the text and the note of the attempt are deleted. */
  const deleted = () => {
    act(() => {
      deleteUnsent(CHANNEL);
    });
  };

  async function saysNothing(toasts: ReturnType<typeof spyOnToasts>, before: number) {
    await settle();
    expect(getScheduleAttempt(CHANNEL)).toBeUndefined();
    expect(field()).toHaveValue('');
    expect(toasts.titles()).toHaveLength(before);
  }

  it.each([
    ['is lost', lost],
    ['is a refusal', () => refusal(403, 'permission.denied')],
    ['has the stored message', undefined],
  ])('says and notes nothing when the answer to Schedule %s', async (_, answer) => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    const held = holdAnswer(
      answer ??
        (() =>
          HttpResponse.json({ ...storedRow, ...api.posts[0] } satisfies ScheduledMessageResponse, {
            status: 201,
          })),
    );
    api.next.push(held.handler);
    await user.type(field(), 'Hello');
    await pickTime(user);
    await held.asked;
    deleted();
    held.answer();
    await saysNothing(toasts, 0);
  });

  it('says and notes nothing when the list is asked after a lost answer', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    api.next.push('lost');
    const held = holdAnswer(lost);
    api.list = held.handler;
    await user.type(field(), 'Hello');
    await pickTime(user);
    await held.asked;
    deleted();
    held.answer();
    await saysNothing(toasts, 0);
  });

  it.each([
    ['no clear answer', lost, false],
    ['"not there"', past, false],
    ['the stored message', undefined, true],
  ])('says, notes and sends nothing when Send got %s', async (_, answer, stored) => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    await leaveInDoubt(user, api, toasts, { stored });
    const held = holdAnswer(answer ?? (() => HttpResponse.json(api.only(), { status: 201 })));
    api.next.push(held.handler);
    await user.click(sendButton());
    await held.asked;
    deleted();
    held.answer();
    await saysNothing(toasts, 1);
    expect(api.sends).toEqual([]);
  });
});
