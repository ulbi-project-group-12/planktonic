import type { ForwardMessageBody } from '@app/contracts';
import { onlineManager } from '@tanstack/react-query';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { useState } from 'react';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { getChannelListQueryKey } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { Conceal } from '@/shared/ui';
import { ForwardMessageDialog } from './forward-message-dialog';
import {
  holdAnswer,
  leaveFromAnotherTab,
  startTestSession,
  testRefreshOutage,
} from '@/shared/lib/testing';
import { toast } from '@/shared/ui/toast';
vi.mock('@/shared/ui/toast', () => ({ toast: vi.fn() }));

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

const SLUG = 'team';
const SOURCE = '019a8f00-0000-7000-8000-000000000001';
const GENERAL = '019a8f00-0000-7000-8000-000000000002';
const SECRET = '019a8f00-0000-7000-8000-000000000003';
const DM = '019a8f00-0000-7000-8000-000000000004';
const MESSAGE = { id: '019a8f00-0000-7000-8000-000000000010', body: 'Ship on Friday' };

function useApi() {
  const posted: unknown[] = [];
  server.use(
    http.get(`*/api/workspaces/${SLUG}/projects`, () =>
      HttpResponse.json([
        { id: 'p1', key: 'WEB', name: 'Website', description: '', canCreateChannel: true },
      ]),
    ),
    http.get(`*/api/workspaces/${SLUG}/projects/WEB/channels`, () =>
      HttpResponse.json([
        { id: SOURCE, name: 'source', description: '', type: 'PRIVATE', archivedAt: null },
        { id: GENERAL, name: 'general', description: '', type: 'PUBLIC', archivedAt: null },
        { id: SECRET, name: 'secret', description: '', type: 'PRIVATE', archivedAt: null },
      ]),
    ),
    http.get(`*/api/workspaces/${SLUG}/direct-messages`, () =>
      HttpResponse.json([
        {
          channelId: DM,
          peer: { userId: '019a8f00-0000-7000-8000-000000000020', name: 'Bob', active: true },
        },
      ]),
    ),
    http.get(`*/api/workspaces/${SLUG}/group-conversations`, () => HttpResponse.json([])),
    http.post(`*/api/channels/${SOURCE}/messages/${MESSAGE.id}/forward`, async ({ request }) => {
      const body = (await request.json()) as { targetChannelId: string; note: string };
      posted.push(body);
      return HttpResponse.json(
        {
          id: '019a8f00-0000-7000-8000-000000000030',
          seq: '1',
          channelId: body.targetChannelId,
          authorId: '019a8f00-0000-7000-8000-000000000021',
          clientMsgId: '019a8f00-0000-7000-8000-000000000031',
          body: body.note,
          createdAt: '2026-12-10T10:00:00.000Z',
          version: 1,
          editedAt: null,
          deletedAt: null,
          deletedByModerator: false,
        },
        { status: 201 },
      );
    }),
  );
  return posted;
}

describe('ForwardMessageDialog (UL-200)', () => {
  it('offers closed targets only for a private source and sends the note', async () => {
    const posted = useApi();
    const onClose = vi.fn();
    renderWithApi(
      <ForwardMessageDialog
        workspaceSlug={SLUG}
        source={{ channelId: SOURCE, type: 'PRIVATE', projectKey: 'WEB' }}
        message={MESSAGE}
        isShown
        onClose={onClose}
      />,
    );
    const user = userEvent.setup();

    expect(screen.getByText('Ship on Friday')).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Send to' }));
    expect(await screen.findByRole('option', { name: '# secret' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Bob' })).toBeInTheDocument();
    // Neither the source itself nor a public channel is offered.
    expect(screen.queryByRole('option', { name: '# general' })).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: '# source' })).not.toBeInTheDocument();
    expect(screen.getByText(/Public channels are not offered/)).toBeInTheDocument();

    await user.click(screen.getByRole('option', { name: '# secret' }));
    await user.type(screen.getByPlaceholderText('Add a note (optional)'), 'FYI');
    await user.click(screen.getByRole('button', { name: 'Forward' }));

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledOnce();
    });
    expect(posted).toEqual([expect.objectContaining({ targetChannelId: SECRET, note: 'FYI' })]);
  });
});

it('hides the quote of a concealed feed, sends nothing and keeps the choice and the note (UL-1120)', async () => {
  const posted = useApi();
  const dialog = (isConcealed: boolean) => (
    <Conceal isConcealed={isConcealed}>
      <ForwardMessageDialog
        workspaceSlug={SLUG}
        source={{ channelId: SOURCE, type: 'PRIVATE', projectKey: 'WEB' }}
        message={MESSAGE}
        isShown
        onClose={vi.fn()}
      />
    </Conceal>
  );
  const { rerender } = renderWithApi(dialog(false));
  const user = userEvent.setup();
  // Found anew each time: a dialog mounted again would have lost them.
  const note = () => screen.getByPlaceholderText('Add a note (optional)');
  const why = () => screen.getByText(/once the page has loaded again/);
  await user.click(await screen.findByRole('button', { name: 'Send to' }));
  await user.click(await screen.findByRole('option', { name: '# secret' }));
  await user.type(note(), 'FYI');
  expect(why()).toHaveClass('invisible');
  rerender(dialog(true));
  expect(screen.getByText('Ship on Friday')).toHaveClass('invisible');
  expect(note()).toHaveValue('FYI');
  expect(screen.getByRole('button', { name: 'Send to' })).toHaveTextContent('# secret');
  expect(screen.getByRole('button', { name: 'Forward' })).toBeDisabled();
  expect(why()).not.toHaveClass('invisible');
  fireEvent.submit(note().closest('form')!);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(posted).toEqual([]);
  rerender(dialog(false));
  expect(screen.getByText('Ship on Friday')).not.toHaveClass('invisible');
  expect(note()).toHaveValue('FYI');
  await user.click(screen.getByRole('button', { name: 'Forward' }));
  await waitFor(() => {
    expect(posted).toEqual([expect.objectContaining({ targetChannelId: SECRET, note: 'FYI' })]);
  });
});

describe('an answer after the session ended', () => {
  it.each([
    ['before anyone signs in', false],
    ['after somebody else signed in', true],
  ])('raises no toast %s', async (_name, nextUserSignsIn) => {
    startTestSession();
    useApi();
    const held = holdAnswer(() =>
      HttpResponse.json({ channelId: SECRET, id: MESSAGE.id }, { status: 201 }),
    );
    server.use(http.post(`*/api/channels/${SOURCE}/messages/${MESSAGE.id}/forward`, held.handler));
    const { queryClient } = renderWithApi(
      <ForwardMessageDialog
        workspaceSlug={SLUG}
        source={{ channelId: SOURCE, type: 'PRIVATE', projectKey: 'WEB' }}
        message={MESSAGE}
        isShown
        onClose={vi.fn()}
      />,
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Send to' }));
    await user.click(await screen.findByRole('option', { name: '# secret' }));
    await user.click(screen.getByRole('button', { name: 'Forward' }));
    await held.asked;

    await leaveFromAnotherTab({ nextUserSignsIn });
    held.answer();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });

    expect(toast).not.toHaveBeenCalled();
  });
});

/** The warning with this text if it can be seen: both keep their place, one of them hidden. */
function shown(text: string | RegExp) {
  return screen.queryAllByText(text).find((element) => !element.closest('.invisible')) ?? null;
}

const FORWARD = `*/api/channels/${SOURCE}/messages/${MESSAGE.id}/forward`;
const WARNING = 'The message may have been forwarded';
const OTHER_PAIR = /An earlier try may have gone through/;

/**
 * The forward endpoint answers each press with the next of `answers`, then with success. `dropped`
 * is a connection that broke; a number is a status, with the api's code when one is given.
 */
function useAnswers(...answers: ('dropped' | number | [number, string])[]) {
  useApi();
  const sent: ForwardMessageBody[] = [];
  server.use(
    http.post(FORWARD, async ({ request }) => {
      const body = (await request.json()) as ForwardMessageBody;
      sent.push(body);
      const answer = answers.shift();
      if (answer === undefined) {
        return HttpResponse.json({ channelId: body.targetChannelId, id: 'copy' }, { status: 201 });
      }
      if (answer === 'dropped') return HttpResponse.error();
      const [status, code] = typeof answer === 'number' ? [answer, undefined] : answer;
      return HttpResponse.json(code ? { code, message: code } : {}, { status });
    }),
  );
  return sent;
}

function Opened({ onClose }: Readonly<{ onClose: () => void }>) {
  const [isOpen, setIsOpen] = useState(true);
  return isOpen ? (
    <ForwardMessageDialog
      workspaceSlug={SLUG}
      source={{ channelId: SOURCE, type: 'PRIVATE', projectKey: 'WEB' }}
      message={MESSAGE}
      isShown
      onClose={() => {
        setIsOpen(false);
        onClose();
      }}
    />
  ) : null;
}

function open() {
  const onClose = vi.fn();
  const view = renderWithApi(<Opened onClose={onClose} />);
  const user = userEvent.setup();
  return {
    ...view,
    user,
    onClose,
    note: () => screen.getByPlaceholderText('Add a note (optional)'),
    async pick(name: string) {
      await user.click(screen.getByRole('button', { name: 'Send to' }));
      await user.click(await screen.findByRole('option', { name }));
    },
    async send() {
      await user.click(screen.getByRole('button', { name: 'Forward' }));
      await waitFor(() => {
        expect(view.queryClient.isMutating()).toBe(0);
      });
    },
  };
}

describe('a lost answer (UL-1036)', () => {
  beforeEach(() => {
    vi.mocked(toast).mockClear();
  });

  it('sends the same key after another channel was tried and keeps the warning by the pair', async () => {
    const sent = useAnswers('dropped', 'dropped');
    const dialog = open();
    await dialog.pick('# secret');
    await dialog.send();
    await waitFor(() => {
      expect(shown(WARNING)).not.toBeNull();
    });

    await dialog.pick('Bob');
    expect(shown(WARNING)).toBeNull();
    expect(shown(OTHER_PAIR)).not.toBeNull();
    await dialog.send();

    await dialog.pick('# secret');
    expect(shown(WARNING)).not.toBeNull();
    await dialog.send();

    expect(sent.map((body) => body.targetChannelId)).toEqual([SECRET, DM, SECRET]);
    expect(sent[2]?.clientMsgId).toBe(sent[0]?.clientMsgId);
    expect(sent[1]?.clientMsgId).not.toBe(sent[0]?.clientMsgId);
    expect(dialog.onClose).toHaveBeenCalledOnce();
  });

  it('warns about an earlier try and sends the changed note under its own key', async () => {
    const sent = useAnswers('dropped', 429);
    const dialog = open();
    await dialog.pick('# secret');
    await dialog.user.type(dialog.note(), 'first');
    await dialog.send();

    await dialog.user.clear(dialog.note());
    await dialog.user.type(dialog.note(), 'second');
    expect(shown(WARNING)).toBeNull();
    expect(shown(OTHER_PAIR)).not.toBeNull();
    // The hidden one keeps its place, so nothing below moves while the note is typed.
    expect(screen.getByText(WARNING).closest('[role="alert"]')).toContainElement(shown(OTHER_PAIR));
    await dialog.send();
    expect(dialog.note()).toHaveValue('second');

    await dialog.user.clear(dialog.note());
    await dialog.user.type(dialog.note(), '  first ');
    expect(shown(WARNING)).not.toBeNull();
    expect(shown(OTHER_PAIR)).toBeNull();
    await dialog.send();

    expect(sent.map((body) => body.note)).toEqual(['first', 'second', '  first ']);
    expect(sent[1]?.clientMsgId).not.toBe(sent[0]?.clientMsgId);
    expect(sent[2]?.clientMsgId).toBe(sent[0]?.clientMsgId);
  });

  it.each([['dropped' as const], [408], [500], [503]])(
    'keeps one key, the note and the warning after %s',
    async (answer) => {
      const sent = useAnswers(answer);
      const dialog = open();
      await dialog.pick('# secret');
      await dialog.user.type(dialog.note(), 'FYI');
      await dialog.send();

      await waitFor(() => {
        expect(shown(WARNING)).not.toBeNull();
      });
      expect(screen.queryByText('Couldn’t forward the message')).not.toBeInTheDocument();
      expect(dialog.note()).toHaveValue('FYI');
      await dialog.send();
      expect(sent[1]?.clientMsgId).toBe(sent[0]?.clientMsgId);
    },
  );

  it.each([
    ['a limit', 429 as const],
    ['a lost channel', [404, 'channel.not_found'] as [number, string]],
    ['a 401', 401 as const],
  ])('stays in doubt after %s, which settles nothing', async (_name, refusal) => {
    const sent = useAnswers('dropped', refusal);
    const dialog = open();
    await dialog.pick('# secret');
    await dialog.send();
    await dialog.send();

    expect(shown(WARNING)).not.toBeNull();
    expect(screen.getByText('Couldn’t forward the message')).toBeInTheDocument();
    await dialog.send();
    expect(sent[2]?.clientMsgId).toBe(sent[0]?.clientMsgId);
  });

  it('raises no doubt by a refusal of the first try', async () => {
    useAnswers(429);
    const dialog = open();
    await dialog.pick('# secret');
    await dialog.send();

    expect(screen.getByText('Couldn’t forward the message')).toBeInTheDocument();
    expect(shown(WARNING)).toBeNull();
  });

  it.each([
    [404, 'message.not_found'],
    [403, 'message.send_forbidden'],
    [403, 'message.forward_forbidden'],
  ])('ends the doubt on %i %s', async (status, code) => {
    const sent = useAnswers('dropped', [status, code]);
    const dialog = open();
    await dialog.pick('# secret');
    await dialog.user.type(dialog.note(), 'FYI');
    await dialog.send();
    await dialog.send();

    expect(shown(WARNING)).toBeNull();
    expect(screen.getByText('Couldn’t forward the message')).toBeInTheDocument();
    expect(dialog.note()).toHaveValue('FYI');
    await dialog.send();
    expect(sent[2]?.clientMsgId).toBe(sent[0]?.clientMsgId);
  });

  it('warns of nothing after a refusal made after the look, also for a changed note', async () => {
    useAnswers('dropped', [403, 'message.send_forbidden']);
    const dialog = open();
    await dialog.pick('# secret');
    await dialog.send();
    await dialog.send();
    await dialog.user.type(dialog.note(), 'changed');

    expect(shown(WARNING)).toBeNull();
    expect(shown(OTHER_PAIR)).toBeNull();
  });

  it('resets keys and doubt when the dialog is closed', async () => {
    const sent = useAnswers('dropped', 'dropped');
    // `onClose` is a stub, so the dialog stays shown and this checks what closing resets. In the app
    // the screen removes the dialog, and the next one starts anew.
    renderWithApi(
      <ForwardMessageDialog
        workspaceSlug={SLUG}
        source={{ channelId: SOURCE, type: 'PRIVATE', projectKey: 'WEB' }}
        message={MESSAGE}
        isShown
        onClose={vi.fn()}
      />,
    );
    const user = userEvent.setup();
    const pickSecret = async () => {
      await user.click(await screen.findByRole('button', { name: 'Send to' }));
      await user.click(await screen.findByRole('option', { name: '# secret' }));
    };
    const send = async () => {
      await user.click(screen.getByRole('button', { name: 'Forward' }));
      await waitFor(() => {
        expect(shown(WARNING)).not.toBeNull();
      });
    };
    await pickSecret();
    await send();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await pickSecret();
    expect(shown(WARNING)).toBeNull();

    await send();
    expect(sent[1]?.clientMsgId).not.toBe(sent[0]?.clientMsgId);
  });

  it('replaces a reused key and ends the doubt', async () => {
    const sent = useAnswers('dropped', [409, 'message.client_msg_id_reused']);
    const dialog = open();
    await dialog.pick('# secret');
    await dialog.send();
    await dialog.send();
    expect(shown(WARNING)).toBeNull();

    await dialog.send();
    expect(sent[2]?.clientMsgId).not.toBe(sent[0]?.clientMsgId);
  });

  it('raises no doubt when the session could not be refreshed', async () => {
    startTestSession();
    useApi();
    const outage = testRefreshOutage();
    const dialog = open();
    await dialog.pick('# secret');
    server.use(...outage.handlers);
    await dialog.send();

    expect(screen.getByText('Couldn’t forward the message')).toBeInTheDocument();
    expect(shown(WARNING)).toBeNull();
  });

  it('sends nothing offline and queues nothing', async () => {
    const sent = useAnswers();
    const dialog = open();
    await dialog.pick('# secret');
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    onlineManager.setOnline(false);
    onTestFinished(() => {
      online.mockRestore();
      onlineManager.setOnline(true);
    });
    await dialog.send();

    expect(screen.getByText('Couldn’t forward the message')).toBeInTheDocument();
    expect(shown(WARNING)).toBeNull();
    expect(sent).toEqual([]);
  });

  it('tries at once when only the query client thinks it is offline', async () => {
    const sent = useAnswers();
    const dialog = open();
    await dialog.pick('# secret');
    onlineManager.setOnline(false);
    onTestFinished(() => {
      onlineManager.setOnline(true);
    });
    await dialog.send();

    expect(sent).toHaveLength(1);
  });

  it('drops the refusal of one channel when another is picked', async () => {
    useAnswers(429);
    const dialog = open();
    await dialog.pick('# secret');
    await dialog.send();
    expect(screen.getByText('Couldn’t forward the message')).toBeInTheDocument();
    await dialog.pick('Bob');

    expect(screen.queryByText('Couldn’t forward the message')).not.toBeInTheDocument();
  });

  /** A dialog whose request is out, and the way to answer it. */
  async function sendNote() {
    const held = holdAnswer(() => HttpResponse.json({}, { status: 429 }));
    server.use(http.post(FORWARD, held.handler));
    const dialog = open();
    await dialog.pick('# secret');
    await dialog.user.type(dialog.note(), 'old');
    await dialog.user.click(screen.getByRole('button', { name: 'Forward' }));
    await held.asked;
    return { dialog, held };
  }

  it('takes no typing while the request is out, and again after it', async () => {
    useApi();
    const { dialog, held } = await sendNote();
    await waitFor(() => {
      expect(dialog.note()).toHaveAttribute('readonly');
    });
    await dialog.user.type(dialog.note(), ' plus NEW');
    await dialog.user.keyboard('{Enter}');
    expect(dialog.note()).toHaveValue('old');

    held.answer();
    await waitFor(() => {
      expect(dialog.note()).not.toHaveAttribute('readonly');
    });
  });

  it('offers no other target while the request is out', async () => {
    useApi();
    const { held } = await sendNote();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Send to' })).toBeDisabled();
    });
    held.answer();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Send to' })).toBeEnabled();
    });
  });

  it('ignores a pick from a list left open over the request', async () => {
    useApi();
    const held = holdAnswer(() => HttpResponse.json({}, { status: 429 }));
    server.use(http.post(FORWARD, held.handler));
    const dialog = open();
    await dialog.pick('# secret');
    const form = dialog.note().closest('form');
    await dialog.user.click(screen.getByRole('button', { name: 'Send to' }));
    const other = await screen.findByRole('option', { name: 'Bob' });
    // Sent without a press outside the list, which would close it.
    fireEvent.submit(form!);
    await held.asked;
    await waitFor(() => {
      expect(dialog.queryClient.isMutating()).toBe(1);
    });
    await dialog.user.click(other);

    expect(screen.getByRole('button', { name: 'Send to', hidden: true })).toHaveTextContent(
      '# secret',
    );
    held.answer();
  });

  it('can be left with Escape while the request is out', async () => {
    useApi();
    const { dialog, held } = await sendNote();
    await dialog.user.keyboard('{Escape}');
    expect(dialog.onClose).toHaveBeenCalledOnce();
    held.answer();
    await waitFor(() => {
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ palette: 'danger' }));
    });
  });

  it.each([
    ['success', 201, 'Message forwarded'],
    ['no answer', 500, WARNING],
    ['a refusal', 429, 'Couldn’t forward the message'],
  ])('tells %s that comes after closing', async (_name, status, title) => {
    useApi();
    const held = holdAnswer(() => HttpResponse.json({ channelId: SECRET, id: 'c' }, { status }));
    server.use(http.post(FORWARD, held.handler));
    const dialog = open();
    await dialog.pick('# secret');
    await dialog.user.click(screen.getByRole('button', { name: 'Forward' }));
    await held.asked;
    await dialog.user.click(screen.getByRole('button', { name: 'Cancel' }));
    held.answer();
    await waitFor(() => {
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title }));
    });

    // Another dialog opened meanwhile would be closed by a second call.
    expect(dialog.onClose).toHaveBeenCalledOnce();
  });

  it('says nothing about a failure after the session ended', async () => {
    startTestSession();
    useApi();
    const held = holdAnswer(() => HttpResponse.json({}, { status: 500 }));
    server.use(http.post(FORWARD, held.handler));
    const dialog = open();
    await dialog.pick('# secret');
    await dialog.user.click(screen.getByRole('button', { name: 'Forward' }));
    await held.asked;
    await leaveFromAnotherTab();
    held.answer();
    await waitFor(() => {
      expect(dialog.queryClient.isMutating()).toBe(0);
    });

    expect(shown(WARNING)).toBeNull();
    expect(toast).not.toHaveBeenCalled();
  });
});

describe('a dialog removed by the screen (UL-1036)', () => {
  it('does not close whatever opened after it', async () => {
    vi.mocked(toast).mockClear();
    useApi();
    const held = holdAnswer(() =>
      HttpResponse.json({ channelId: SECRET, id: 'c' }, { status: 201 }),
    );
    server.use(http.post(FORWARD, held.handler));
    const dialog = open();
    await dialog.pick('# secret');
    await dialog.user.click(screen.getByRole('button', { name: 'Forward' }));
    await held.asked;
    dialog.unmount();
    held.answer();
    await waitFor(() => {
      expect(toast).toHaveBeenCalledOnce();
    });

    expect(dialog.onClose).not.toHaveBeenCalled();
  });
});

describe('the retry of a lost try, answered after closing (UL-1036)', () => {
  it.each([
    ['a limit', 429, undefined, WARNING],
    [
      'a refusal made after the look',
      403,
      'message.send_forbidden',
      'Couldn’t forward the message',
    ],
  ])('tells the truth about %s', async (_name, status, code, title) => {
    vi.mocked(toast).mockClear();
    useAnswers('dropped');
    const dialog = open();
    await dialog.pick('# secret');
    await dialog.send();
    const held = holdAnswer(() => HttpResponse.json({ code, message: 'no' }, { status }));
    server.use(http.post(FORWARD, held.handler));
    await dialog.user.click(screen.getByRole('button', { name: 'Forward' }));
    await held.asked;
    await dialog.user.click(screen.getByRole('button', { name: 'Cancel' }));
    held.answer();
    await waitFor(() => {
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title }));
    });
  });
});

it('keeps the chosen channel and the note while the lists are out after a reconnect (UL-1115)', async () => {
  const posted = useApi();
  const { queryClient } = renderWithApi(
    <ForwardMessageDialog
      workspaceSlug={SLUG}
      source={{ channelId: SOURCE, type: 'PRIVATE', projectKey: 'WEB' }}
      message={MESSAGE}
      isShown
      onClose={vi.fn()}
    />,
  );
  const user = userEvent.setup();
  const target = () => screen.getByRole('button', { name: 'Send to' });
  await user.click(target());
  await user.click(await screen.findByRole('option', { name: '# secret' }));
  await user.type(screen.getByPlaceholderText('Add a note (optional)'), 'FYI');
  expect(target()).toHaveTextContent('# secret');

  const channels = queryClient
    .getQueryCache()
    .find({ queryKey: getChannelListQueryKey(SLUG, 'WEB') })!;
  act(() => {
    channels.setState({ data: undefined, status: 'pending' });
  });
  await waitFor(() => {
    expect(target()).not.toHaveTextContent('secret');
  });
  expect(target()).not.toHaveTextContent(SECRET);
  expect(screen.getByRole('button', { name: 'Forward' })).toBeDisabled();

  await act(() => channels.fetch());
  await waitFor(() => {
    expect(target()).toHaveTextContent('# secret');
  });
  await user.click(screen.getByRole('button', { name: 'Forward' }));
  await waitFor(() => {
    expect(posted).toEqual([expect.objectContaining({ targetChannelId: SECRET, note: 'FYI' })]);
  });
});
