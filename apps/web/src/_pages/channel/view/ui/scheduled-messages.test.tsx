import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ScheduledMessageResponse } from '@app/contracts';
import { signOut } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { holdAnswer, renderWithApi, startTestSession } from '@/shared/lib/testing';
import * as toastModule from '@/shared/ui/toast';
import { notePublishedKeys, resetComposerDrafts, setChannelDraft } from '../model/composer-drafts';
import { toLocalInputValue } from '../model/scheduled-messages';
import { MessageComposer, type MentionSource } from './message-composer';
import { ScheduledMessagesPanel } from './scheduled-messages-panel';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const WORKSPACE = 'acme';
const IRINA = '019a8f00-0000-7000-8000-00000000000b';

const people: MentionSource = {
  kind: 'people',
  people: [{ userId: IRINA, name: 'Ирина' }],
  offerHere: true,
};

/** The scheduled-message POSTs of a test, answered as the server would. */
function capturePosts(): { body: string; sendAt: string; clientMsgId: string }[] {
  const posts: { body: string; sendAt: string; clientMsgId: string }[] = [];
  server.use(
    http.post(`*/api/channels/${CHANNEL}/scheduled-messages`, async ({ request }) => {
      const body = (await request.json()) as (typeof posts)[number];
      posts.push(body);
      return HttpResponse.json(scheduled({ body: body.body, sendAt: body.sendAt }), {
        status: 201,
      });
    }),
  );
  return posts;
}

function scheduled(overrides: Partial<ScheduledMessageResponse> = {}): ScheduledMessageResponse {
  return {
    id: '019a8f00-0000-7000-8000-0000000000aa',
    channelId: CHANNEL,
    clientMsgId: '019a8f00-0000-7000-8000-000000000004',
    body: 'good morning',
    sendAt: '2099-12-11T06:00:00.000Z',
    status: 'pending',
    failureCode: null,
    createdAt: '2026-12-10T18:00:00.000Z',
    ...overrides,
  };
}

beforeEach(() => {
  resetComposerDrafts();
});

describe('scheduling from the composer', () => {
  it('schedules the draft for a ready-made time and clears it', async () => {
    const posts: { body: string; sendAt: string; clientMsgId: string }[] = [];
    server.use(
      http.post(`*/api/channels/${CHANNEL}/scheduled-messages`, async ({ request }) => {
        const body = (await request.json()) as (typeof posts)[number];
        posts.push(body);
        return HttpResponse.json(scheduled({ body: body.body, sendAt: body.sendAt }), {
          status: 201,
        });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<MessageComposer channelId={CHANNEL} channelName="general" isArchived={false} />);

    const textarea = screen.getByLabelText('Message');
    await user.type(textarea, 'Hello later');
    await user.click(screen.getByRole('button', { name: 'Schedule message' }));
    await user.click(await screen.findByRole('menuitem', { name: /Tomorrow at 9:00/ }));

    await waitFor(() => {
      expect(posts).toHaveLength(1);
      expect(textarea).toHaveValue('');
    });
    const expected = new Date();
    expected.setDate(expected.getDate() + 1);
    expected.setHours(9, 0, 0, 0);
    expect(posts[0]).toMatchObject({ body: 'Hello later', sendAt: expected.toISOString() });
  });

  it('keeps the draft when the server refuses', async () => {
    server.use(
      http.post(`*/api/channels/${CHANNEL}/scheduled-messages`, () =>
        HttpResponse.json(
          {
            statusCode: 403,
            code: 'message.send_forbidden',
            message: 'Message sending forbidden',
            error: 'Forbidden',
          },
          { status: 403 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<MessageComposer channelId={CHANNEL} channelName="general" isArchived={false} />);

    const textarea = screen.getByLabelText('Message');
    await user.type(textarea, 'Hello later');
    await user.click(screen.getByRole('button', { name: 'Schedule message' }));
    await user.click(await screen.findByRole('menuitem', { name: /In 1 hour/ }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Schedule message' })).toBeEnabled();
    });
    expect(textarea).toHaveValue('Hello later');
  });

  it('retries a schedule whose answer was lost under the same clientMsgId', async () => {
    const posts = capturePosts();
    const lost: string[] = [];
    server.use(
      http.post(
        `*/api/channels/${CHANNEL}/scheduled-messages`,
        async ({ request }) => {
          lost.push(((await request.json()) as { clientMsgId: string }).clientMsgId);
          return HttpResponse.error();
        },
        { once: true },
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<MessageComposer channelId={CHANNEL} channelName="general" isArchived={false} />);

    const textarea = screen.getByLabelText('Message');
    await user.type(textarea, 'Hello later');
    await user.click(screen.getByRole('button', { name: 'Schedule message' }));
    await user.click(await screen.findByRole('menuitem', { name: /In 1 hour/ }));
    await waitFor(() => {
      expect(lost).toHaveLength(1);
      expect(screen.getByRole('button', { name: 'Schedule message' })).toBeEnabled();
    });
    expect(textarea).toHaveValue('Hello later');

    await user.click(screen.getByRole('button', { name: 'Schedule message' }));
    await user.click(await screen.findByRole('menuitem', { name: /In 1 hour/ }));
    await waitFor(() => {
      expect(posts).toHaveLength(1);
    });
    expect(posts[0]?.clientMsgId).toBe(lost[0]);
  });

  it('keeps text typed while the schedule request was in flight', async () => {
    let answer: (() => void) | undefined;
    let responded = false;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    server.use(
      http.post(`*/api/channels/${CHANNEL}/scheduled-messages`, async ({ request }) => {
        const body = (await request.json()) as { body: string; sendAt: string };
        await answered;
        responded = true;
        return HttpResponse.json(scheduled({ body: body.body, sendAt: body.sendAt }), {
          status: 201,
        });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<MessageComposer channelId={CHANNEL} channelName="general" isArchived={false} />);

    const textarea = screen.getByLabelText('Message');
    await user.type(textarea, 'first');
    await user.click(screen.getByRole('button', { name: 'Schedule message' }));
    await user.click(await screen.findByRole('menuitem', { name: /In 1 hour/ }));
    await user.type(textarea, ' and more');
    answer?.();

    await waitFor(() => {
      expect(responded).toBe(true);
    });
    // Let the answer settle: a clear of the draft would happen now.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(textarea).toHaveValue('first and more');
  });

  it.each([201, 500])(
    'says and clears nothing when the answer (%i) comes after a sign-out',
    async (status) => {
      startTestSession();
      const held = holdAnswer(() => HttpResponse.json(scheduled(), { status }));
      server.use(http.post(`*/api/channels/${CHANNEL}/scheduled-messages`, held.handler));
      const user = userEvent.setup();
      const { queryClient } = renderWithApi(
        <MessageComposer channelId={CHANNEL} channelName="general" isArchived={false} />,
      );
      const textarea = screen.getByLabelText('Message');
      await user.type(textarea, 'same words');
      await user.click(screen.getByRole('button', { name: 'Schedule message' }));
      await user.click(await screen.findByRole('menuitem', { name: /In 1 hour/ }));
      await held.asked;
      const toast = vi.spyOn(toastModule, 'toast');
      onTestFinished(() => {
        toast.mockRestore();
      });
      await act(() => signOut());
      act(() => {
        setChannelDraft(CHANNEL, 'same words');
      });

      held.answer();
      await waitFor(() => {
        expect(queryClient.isMutating()).toBe(0);
      });
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

      expect(textarea).toHaveValue('same words');
      expect(toast).not.toHaveBeenCalled();
    },
  );

  it('offers no scheduling for an empty draft', () => {
    renderWithApi(<MessageComposer channelId={CHANNEL} channelName="general" isArchived={false} />);
    expect(screen.getByRole('button', { name: 'Schedule message' })).toBeDisabled();
  });

  it('schedules a picked mention as <@userId>, as the send does', async () => {
    const posts = capturePosts();
    const user = userEvent.setup();
    renderWithApi(
      <MessageComposer
        channelId={CHANNEL}
        channelName="general"
        isArchived={false}
        mentionSource={people}
      />,
    );

    const composer = screen.getByRole('combobox', { name: 'Message' });
    await user.type(composer, 'привет @Ир');
    await user.keyboard('{Enter}');
    await user.type(composer, 'и @here');
    expect(composer).toHaveValue('привет @Ирина и @here');
    await user.click(screen.getByRole('button', { name: 'Schedule message' }));
    await user.click(await screen.findByRole('menuitem', { name: /In 1 hour/ }));

    await waitFor(() => {
      expect(posts).toHaveLength(1);
    });
    // `@here` was typed, not picked: it stays text, as in a normal send.
    expect(posts[0]?.body).toBe(`привет <@${IRINA}> и @here`);
  });

  it('turns scheduling off while a file is attached, with the reason, and back on without it', async () => {
    const user = userEvent.setup();
    renderWithApi(<MessageComposer channelId={CHANNEL} channelName="general" isArchived={false} />);

    await user.type(screen.getByLabelText('Message'), 'with a file');
    expect(screen.getByRole('button', { name: 'Schedule message' })).toBeEnabled();

    // Too large: refused in the browser, so no upload is mocked; it still sits in the composer.
    const file = new File(['x'], 'huge.bin', { type: 'application/octet-stream' });
    Object.defineProperty(file, 'size', { value: 25 * 1024 * 1024 + 1 });
    await user.upload(screen.getByTestId('composer-file-input'), file);
    await screen.findByRole('alert');

    expect(screen.getByRole('button', { name: 'Schedule message' })).toBeDisabled();
    expect(
      screen.getByLabelText('Files cannot be scheduled: send them now or remove them first.'),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Remove huge.bin' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Schedule message' })).toBeEnabled();
    });
  });

  it('offers no scheduling in a thread reply: a scheduled message is a channel message', () => {
    renderWithApi(
      <MessageComposer
        channelId={CHANNEL}
        channelName="general"
        isArchived={false}
        draftKey={`thread:${CHANNEL}`}
        onSubmitMessage={() => undefined}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Schedule message' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument();
  });
});

describe('ScheduledMessagesPanel', () => {
  it('stays hidden while nothing is scheduled', async () => {
    server.use(
      http.get('*/api/scheduled-messages', () => HttpResponse.json({ scheduledMessages: [] })),
    );
    const { container } = renderWithApi(
      <ScheduledMessagesPanel workspaceSlug={WORKSPACE} channelId={CHANNEL} />,
    );
    await waitFor(() => {
      expect(container).toBeEmptyDOMElement();
    });
  });

  it('lists them, shows why one failed, and sends one now', async () => {
    let items = [
      scheduled(),
      scheduled({
        id: '019a8f00-0000-7000-8000-0000000000bb',
        body: 'archived meanwhile',
        status: 'failed',
        failureCode: 'message.send_forbidden',
      }),
    ];
    const sent: string[] = [];
    server.use(
      http.get('*/api/scheduled-messages', () => HttpResponse.json({ scheduledMessages: items })),
      http.post<{ id: string }>('*/api/scheduled-messages/:id/send', ({ params }) => {
        sent.push(params.id);
        items = items.filter((item) => item.id !== params.id);
        return HttpResponse.json({}, { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<ScheduledMessagesPanel workspaceSlug={WORKSPACE} channelId={CHANNEL} />);

    await user.click(await screen.findByRole('button', { name: /2 scheduled/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('good morning')).toBeInTheDocument();
    expect(within(dialog).getByRole('alert')).toHaveTextContent(/send/i);

    const first = within(dialog).getByText('good morning').closest('li')!;
    await user.click(within(first).getByRole('button', { name: 'Send now' }));

    await waitFor(() => {
      expect(sent).toEqual(['019a8f00-0000-7000-8000-0000000000aa']);
    });
    await waitFor(() => {
      expect(within(dialog).queryByText('good morning')).not.toBeInTheDocument();
    });
  });

  it('shows mentions as names, edits them as names and saves them as tokens', async () => {
    let items = [scheduled({ body: `ping <@${IRINA}> and <!here>` })];
    const patches: string[] = [];
    server.use(
      http.get('*/api/scheduled-messages', () => HttpResponse.json({ scheduledMessages: items })),
      http.get(`*/api/workspaces/${WORKSPACE}/members`, () =>
        HttpResponse.json([{ userId: IRINA, name: 'Ирина', role: 'MEMBER' }]),
      ),
      http.patch<{ id: string }>('*/api/scheduled-messages/:id', async ({ request }) => {
        const { body } = (await request.json()) as { body: string };
        patches.push(body);
        items = [{ ...items[0]!, body }];
        return HttpResponse.json(items[0]);
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<ScheduledMessagesPanel workspaceSlug={WORKSPACE} channelId={CHANNEL} />);

    await user.click(await screen.findByRole('button', { name: /1 scheduled/ }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('@Ирина')).toBeInTheDocument();
    expect(within(dialog).getByText('@here')).toBeInTheDocument();
    expect(dialog).not.toHaveTextContent('<@');
    expect(dialog).not.toHaveTextContent('<!here>');

    await user.click(within(dialog).getByRole('button', { name: 'Edit' }));
    const text = within(dialog).getByLabelText('Scheduled message text');
    expect(text).toHaveValue('ping @Ирина and @here');

    await user.type(text, '!');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(patches).toEqual([`ping <@${IRINA}> and <!here>!`]);
    });

    // A mention that was deleted is forgotten: the same name typed by hand is text.
    await user.click(await within(dialog).findByRole('button', { name: 'Edit' }));
    const again = within(dialog).getByLabelText('Scheduled message text');
    await user.clear(again);
    await user.type(again, 'ask @Ирина');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(patches[1]).toBe('ask @Ирина');
    });
  });

  it('locks the text while saving and checks the limit on what is sent', async () => {
    const token = `<@${IRINA}>`;
    const items = [scheduled({ body: `${token} ${'x'.repeat(4000 - token.length - 1)}` })];
    let answer: (() => void) | undefined;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    server.use(
      http.get('*/api/scheduled-messages', () => HttpResponse.json({ scheduledMessages: items })),
      http.get(`*/api/workspaces/${WORKSPACE}/members`, () =>
        HttpResponse.json([{ userId: IRINA, name: 'Ирина', role: 'MEMBER' }]),
      ),
      http.patch('*/api/scheduled-messages/:id', async () => {
        await answered;
        return HttpResponse.json(items[0]);
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<ScheduledMessagesPanel workspaceSlug={WORKSPACE} channelId={CHANNEL} />);

    await user.click(await screen.findByRole('button', { name: /1 scheduled/ }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText(/@Ирина/);
    await user.click(within(dialog).getByRole('button', { name: 'Edit' }));
    const text = within(dialog).getByLabelText('Scheduled message text');

    // The box holds fewer than 4000 characters, but `@Ирина` goes back as the longer token.
    await user.type(text, '!');
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(
      within(dialog).getByText(/^Shorten the message to 4.?000 characters/),
    ).toBeInTheDocument();

    await user.type(text, '{Backspace}{Backspace}');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(text).toBeDisabled();
    });
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled();
    answer?.();
    await waitFor(() => {
      expect(within(dialog).queryByLabelText('Scheduled message text')).not.toBeInTheDocument();
    });
  });
});

describe('a scheduled text whose earlier version is in the channel already (UL-1051)', () => {
  const failed = scheduled({
    body: `Hi <@${IRINA}>, changed`,
    status: 'failed',
    failureCode: 'scheduled_message.already_sent',
  });

  it('says why, and can be copied, changed, moved and sent although its key is used', async () => {
    notePublishedKeys(CHANNEL, [failed.clientMsgId]);
    const sent = vi.fn();
    server.use(
      http.get('*/api/scheduled-messages', () =>
        HttpResponse.json({ scheduledMessages: [failed] }),
      ),
      http.get(`*/api/workspaces/${WORKSPACE}/members`, () =>
        HttpResponse.json([{ userId: IRINA, name: 'Ирина', role: 'MEMBER' }]),
      ),
      http.post(`*/api/scheduled-messages/${failed.id}/send`, () => {
        sent();
        return HttpResponse.error();
      }),
    );
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    renderWithApi(<ScheduledMessagesPanel workspaceSlug={WORKSPACE} channelId={CHANNEL} />);
    await user.click(await screen.findByRole('button', { name: /1 scheduled/ }));

    expect(await screen.findByText('@Ирина')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'An earlier version of this message is already in the channel, so this text was not sent.',
    );
    for (const name of ['Reschedule', 'Edit']) {
      expect(screen.getByRole('button', { name })).toBeEnabled();
    }
    expect(screen.queryByText('Already in the channel')).toBeNull();
    // The last button: the others stay where they were before it came.
    const copy = screen.getByRole('button', { name: 'Copy' });
    expect(copy.parentElement?.lastElementChild).toBe(copy);
    await user.click(copy);
    expect(writeText).toHaveBeenCalledWith('Hi @Ирина, changed');
    await user.click(screen.getByRole('button', { name: 'Send now' }));
    await waitFor(() => {
      expect(sent).toHaveBeenCalledOnce();
    });
  });
});

describe('while the channel is not confirmed after a reconnect (UL-1120)', () => {
  it('keeps the dialog of a chosen time, schedules nothing and says why', async () => {
    const posts = capturePosts();
    const user = userEvent.setup();
    const composer = (isWaiting: boolean) => (
      <MessageComposer
        channelId={CHANNEL}
        channelName="general"
        isArchived={false}
        isWaiting={isWaiting}
      />
    );
    const { rerender } = renderWithApi(composer(false));
    await user.type(screen.getByLabelText('Message'), 'Hello later');
    await user.click(screen.getByRole('button', { name: 'Schedule message' }));
    await screen.findByRole('menu');
    // An open menu only closes: nothing has been chosen there.
    rerender(composer(true));
    await waitFor(() => {
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });
    rerender(composer(false));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Schedule message' }));
    await user.click(await screen.findByRole('menuitem', { name: /Custom time/ }));
    const dialog = within(await screen.findByRole('dialog'));
    const why = () => dialog.getByText(/once the page has loaded again/);
    expect(why()).toHaveClass('invisible');
    rerender(composer(true));
    expect(dialog.getByRole('button', { name: 'Schedule' })).toBeDisabled();
    expect(why()).not.toHaveClass('invisible');
    rerender(composer(false));
    await user.click(dialog.getByRole('button', { name: 'Schedule' }));
    await waitFor(() => {
      expect(posts).toHaveLength(1);
    });
  });

  it('does not send a scheduled message now', async () => {
    server.use(
      http.get('*/api/scheduled-messages', () =>
        HttpResponse.json({ scheduledMessages: [scheduled()] }),
      ),
    );
    const list = (isWaiting: boolean) => (
      <ScheduledMessagesPanel workspaceSlug="team" channelId={CHANNEL} isWaiting={isWaiting} />
    );
    const { rerender } = renderWithApi(list(false));
    await userEvent.click(await screen.findByRole('button', { name: '1 scheduled' }));
    expect(await screen.findByRole('button', { name: 'Send now' })).toBeEnabled();
    rerender(list(true));
    expect(screen.getByRole('button', { name: 'Send now' })).toBeDisabled();
    expect(screen.getByText(/once the page has loaded again/)).toBeInTheDocument();
  });

  it('does not move a scheduled message, and keeps the chosen time', async () => {
    const patches: unknown[] = [];
    server.use(
      http.get('*/api/scheduled-messages', () =>
        HttpResponse.json({ scheduledMessages: [scheduled({ status: 'failed' })] }),
      ),
      http.patch('*/api/scheduled-messages/:id', async ({ request }) => {
        patches.push(await request.json());
        return HttpResponse.json(scheduled());
      }),
    );
    const user = userEvent.setup();
    const list = (isWaiting: boolean) => (
      <ScheduledMessagesPanel workspaceSlug="team" channelId={CHANNEL} isWaiting={isWaiting} />
    );
    const { rerender } = renderWithApi(list(true));
    await user.click(await screen.findByRole('button', { name: '1 scheduled' }));
    expect(await screen.findByRole('button', { name: 'Reschedule' })).toBeDisabled();
    rerender(list(false));
    await user.click(screen.getByRole('button', { name: 'Reschedule' }));
    const dialog = within(await screen.findByRole('dialog', { name: /reschedule/i }));
    const time = dialog.getByLabelText<HTMLInputElement>(/time/i);
    const chosen = toLocalInputValue(new Date(Date.now() + 30 * 24 * 3600 * 1000));
    fireEvent.change(time, { target: { value: chosen } });
    rerender(list(true));
    expect(dialog.getByRole('button', { name: 'Reschedule' })).toBeDisabled();
    expect(dialog.getByText(/once the page has loaded again/)).not.toHaveClass('invisible');
    rerender(list(false));
    expect(time).toHaveValue(chosen);
    await user.click(dialog.getByRole('button', { name: 'Reschedule' }));
    await waitFor(() => {
      expect(patches).toEqual([{ sendAt: new Date(chosen).toISOString() }]);
    });
  });
});
