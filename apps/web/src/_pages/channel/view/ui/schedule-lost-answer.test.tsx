import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ScheduledMessageResponse } from '@app/contracts';
import { signOut } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { holdAnswer, renderWithApi, startTestSession } from '@/shared/lib/testing';
import * as toastModule from '@/shared/ui/toast';
import { resetComposerDrafts, setChannelDraft } from '../model/composer-drafts';
import { MessageComposer } from './message-composer';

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

interface ScheduleBody {
  body: string;
  sendAt: string;
  clientMsgId: string;
}

const refusal = (status: number, code: string) =>
  HttpResponse.json({ statusCode: status, code, message: code, error: code }, { status });

/**
 * A server that treats a key as the real one does (`ScheduledMessagesService.create`): a stored key
 * gives its row back whatever else the request says, and the time is checked only for a new one.
 */
function fakeServer() {
  const rows = new Map<string, ScheduledMessageResponse>();
  const state = {
    rows,
    /** Every POST that schedules or asks. */
    posts: [] as ScheduleBody[],
    /** Ordinary sends. */
    sends: [] as { body: string; clientMsgId: string }[],
    listReads: 0,
    /** What becomes of the next schedule requests, first one first. */
    next: [] as ('storedAndLost' | 'lost' | (() => Response | Promise<Response>))[],
    list: undefined as undefined | (() => Response | Promise<Response>),
    only: () => {
      const [row] = [...rows.values()];
      if (row === undefined || rows.size > 1) throw new Error('expected one scheduled message');
      return row;
    },
    /** The messages the channel ends up with once every scheduled time has come. */
    delivered: () => new Set([...rows.keys(), ...state.sends.map((send) => send.clientMsgId)]).size,
  };
  server.use(
    http.post(SCHEDULED_URL, async ({ request }) => {
      const input = (await request.json()) as ScheduleBody;
      state.posts.push(input);
      const fate = state.next.shift();
      if (fate === 'lost') return HttpResponse.error();
      if (typeof fate === 'function') return fate();
      let row = rows.get(input.clientMsgId);
      if (row === undefined) {
        if (Date.parse(input.sendAt) <= Date.now()) {
          return refusal(400, 'scheduled_message.send_at_invalid');
        }
        row = {
          id: crypto.randomUUID(),
          channelId: CHANNEL,
          ...input,
          status: 'pending',
          failureCode: null,
          createdAt: new Date().toISOString(),
        };
        rows.set(input.clientMsgId, row);
      }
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
      const input = (await request.json()) as { body: string; clientMsgId: string };
      state.sends.push(input);
      return HttpResponse.json(
        {
          id: crypto.randomUUID(),
          seq: '1',
          channelId: CHANNEL,
          authorId: USER,
          ...input,
          createdAt: new Date().toISOString(),
          version: 1,
          editedAt: null,
          deletedAt: null,
          deletedByModerator: false,
        },
        { status: 201 },
      );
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

/** Types a text and schedules it; the server stores it or not, the answer and the check are lost. */
async function leaveInDoubt(
  user: User,
  api: ReturnType<typeof fakeServer>,
  toasts: ReturnType<typeof spyOnToasts>,
  { stored }: { stored: boolean },
) {
  api.next.push(stored ? 'storedAndLost' : 'lost');
  api.list = () => HttpResponse.error();
  await user.type(field(), 'Helo later');
  await pickTime(user);
  await waitFor(() => {
    expect(toasts.titles()).toEqual(['Could not confirm that the message is scheduled']);
  });
  expect(field()).toHaveValue('Helo later');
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
    expect(toasts.last()?.description).toMatch(/text in the field/);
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

  it('(c) sends under the same key when nothing is scheduled', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    await leaveInDoubt(user, api, toasts, { stored: false });

    await user.type(field(), '!{Enter}');

    await waitFor(() => {
      expect(api.sends).toHaveLength(1);
    });
    // The same key: should the first request still arrive, the server sees one message.
    expect(api.sends[0]).toMatchObject({
      body: 'Helo later!',
      clientMsgId: api.posts[0]?.clientMsgId,
    });
    expect(field()).toHaveValue('');
    expect(api.rows.size).toBe(0);

    // The question is settled: the next message has a key of its own and asks nothing.
    await user.type(field(), 'Next{Enter}');
    await waitFor(() => {
      expect(api.sends).toHaveLength(2);
    });
    expect(api.sends[1]?.clientMsgId).not.toBe(api.sends[0]?.clientMsgId);
    expect(api.posts).toHaveLength(2);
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
      expect(api.delivered()).toBe(1);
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

  it.each([
    [400, 'scheduled_message.send_at_invalid'],
    [409, 'message.client_msg_id_reused'],
  ])('ends the doubt when the server has looked the key up (%i)', async (status, code) => {
    const api = fakeServer();
    const toasts = spyOnToasts();
    const user = userEvent.setup();
    renderWithApi(composer());
    await leaveInDoubt(user, api, toasts, { stored: false });
    api.next.push(() => refusal(status, code));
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
    expect(toasts.last()?.description).toMatch(/text in the field/);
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
    await waitFor(() => {
      expect(api.sends).toEqual([expect.objectContaining({ body: 'Helo later now' })]);
    });
  });

  it('sends nothing if a file was added while it asked, and keeps the file', async () => {
    const api = fakeServer();
    const toasts = spyOnToasts();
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
    const user = userEvent.setup();
    renderWithApi(composer());
    await leaveInDoubt(user, api, toasts, { stored: false });
    const held = holdAnswer(() => refusal(400, 'scheduled_message.send_at_invalid'));
    api.next.push(held.handler);
    await user.click(sendButton());
    await held.asked;
    await user.upload(
      screen.getByTestId('composer-file-input'),
      new File(['hello'], 'notes.txt', { type: 'text/plain' }),
    );
    await screen.findByText('Uploaded');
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
});
