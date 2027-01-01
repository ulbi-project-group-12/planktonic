import { onlineManager } from '@tanstack/react-query';
import { act, cleanup, configure, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { useState } from 'react';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { sessionStore } from '@/shared/api';
import { uuidv7 } from '@/shared/lib';
import { SaveDecisionDialog } from './save-decision-dialog';
import {
  holdAnswer,
  holdExitAnimation,
  leaveFromAnotherTab,
  renderWithApi,
  startTestSession,
} from '@/shared/lib/testing';
import { dismissToast, toast } from '@/shared/ui/toast';
vi.mock('@/shared/ui/toast', () => ({ toast: vi.fn(() => 'toast-id'), dismissToast: vi.fn() }));

const SLUG = 'team';
const MESSAGE = {
  id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
  body: '**Use PostgreSQL** for the main DB\nwe need JSONB',
};

// jsdom has no layout to scroll.
HTMLElement.prototype.scrollIntoView = vi.fn();

const pushMock = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock }),
}));

function useApi(status = 201) {
  let posted: unknown;
  server.use(
    http.post(`/api/workspaces/${SLUG}/projects/WEB/decisions`, async ({ request }) => {
      posted = await request.json();
      if (status !== 201) {
        return HttpResponse.json(
          {
            statusCode: 403,
            code: 'decision.source_message_forbidden',
            message: 'A decision cannot be saved from this message',
            error: 'Forbidden',
          },
          { status },
        );
      }
      const body = posted as { title: string; body: string };
      return HttpResponse.json(
        {
          id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec9',
          projectKey: 'WEB',
          title: body.title,
          body: body.body,
          status: 'ACCEPTED',
          author: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2', name: 'Ann' },
          createdAt: '2026-12-10T09:00:00.000Z',
          sourceMessage: {
            messageId: MESSAGE.id,
            channelId: '0198e99f-5b4d-7b3f-b58f-0e675c876ec3',
            deleted: false,
            channelReadable: true,
          },
        },
        { status: 201 },
      );
    }),
  );
  return () => posted;
}

function renderDialog(
  sourceMessage = MESSAGE,
  props: { isThread?: boolean; shownTo?: string } = {},
) {
  const onClose = vi.fn();
  const { unmount } = renderWithApi(
    <SaveDecisionDialog
      workspaceSlug={SLUG}
      projectKey="WEB"
      sourceMessage={sourceMessage}
      isShown
      onClose={onClose}
      {...props}
    />,
    { locale: 'en' },
  );
  return { onClose, unmount };
}

describe('SaveDecisionDialog', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
    pushMock.mockClear();
  });

  it('prefills the title and the description from the message', async () => {
    useApi();
    renderDialog();
    expect(await screen.findByLabelText(/^Decision/)).toHaveValue('Use PostgreSQL for the main DB');
    expect(screen.getByLabelText(/^Context and reasons/)).toHaveValue(MESSAGE.body);
  });

  it('saves the decision with its source message and closes', async () => {
    const posted = useApi();
    const user = userEvent.setup();
    const { onClose } = renderDialog();

    const title = await screen.findByLabelText(/^Decision/);
    await user.clear(title);
    await user.type(title, 'Use PostgreSQL');
    await user.click(screen.getByRole('button', { name: 'Save decision' }));

    await waitFor(() => {
      expect(onClose).toHaveBeenCalled();
    });
    expect(posted()).toEqual({
      title: 'Use PostgreSQL',
      body: MESSAGE.body,
      sourceMessageId: MESSAGE.id,
      clientRequestId: expect.any(String) as string,
    });
  });

  it('saves a thread by its root, apart from a save of that message (UL-378)', async () => {
    const source = { ...MESSAGE, id: uuidv7() };
    const user = userEvent.setup();
    const sent: Record<string, unknown>[] = [];
    server.use(
      http.post(`/api/workspaces/${SLUG}/projects/WEB/decisions`, async ({ request }) => {
        sent.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.error();
      }),
    );
    for (const isThread of [false, true]) {
      const { unmount } = renderDialog(source, { isThread });
      // The lost answer of the message's save is not shown here.
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Save decision' }));
      await screen.findByRole('alert');
      unmount();
    }
    expect(sent[0]).toMatchObject({ sourceMessageId: source.id });
    expect(sent[0]).not.toHaveProperty('sourceThreadRootId');
    expect(sent[1]).toMatchObject({ sourceThreadRootId: source.id });
    expect(sent[1]).not.toHaveProperty('sourceMessageId');
    expect(sent[1]?.clientRequestId).not.toBe(sent[0]?.clientRequestId);
  });

  it.each(['Website', undefined])(
    'says who will read the text: private channel of %s',
    (shownTo) => {
      renderDialog(MESSAGE, { shownTo });
      const body = screen.getByLabelText(/^Context and reasons/);
      const warning = /everyone in project Website will see this text/;
      if (shownTo) expect(body).toHaveAccessibleDescription(warning);
      else expect(body).not.toHaveAccessibleDescription(warning);
    },
  );

  describe('a window that goes without being closed (UL-378)', () => {
    const offered = () =>
      vi.mocked(toast).mock.calls.filter(([{ action }]) => action?.label === 'Copy my text');
    beforeEach(() => {
      vi.mocked(toast).mockClear();
    });

    it('offers what was typed to copy, and again when the copying fails', async () => {
      const user = userEvent.setup();
      const writeText = vi
        .spyOn(navigator.clipboard, 'writeText')
        .mockRejectedValueOnce(new Error('denied'))
        .mockResolvedValue();
      const { unmount } = renderDialog();
      await user.type(screen.getByLabelText(/^Decision/), ', version 18');
      unmount();

      await waitFor(() => {
        expect(offered()).toHaveLength(1);
      });
      offered()[0]?.[0].action?.onClick();
      await waitFor(() => {
        expect(offered()).toHaveLength(2);
      });
      offered()[1]?.[0].action?.onClick();
      await waitFor(() => {
        expect(toast).toHaveBeenCalledWith({ palette: 'success', title: 'Text copied' });
      });
      // Only the field that was changed.
      expect(writeText).toHaveBeenLastCalledWith('Use PostgreSQL for the main DB, version 18');
    });

    it('goes with the session, and gives nothing to the next account', async () => {
      startTestSession();
      const user = userEvent.setup();
      const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
      writeText.mockClear();
      const { unmount } = renderDialog();
      await user.type(screen.getByLabelText(/^Decision/), ', version 18');
      unmount();
      await waitFor(() => {
        expect(offered()).toHaveLength(1);
      });
      await leaveFromAnotherTab();
      expect(dismissToast).toHaveBeenCalledWith('toast-id');
      offered()[0]?.[0].action?.onClick();
      expect(writeText).not.toHaveBeenCalled();
    });

    it('says nothing when nothing was typed, or the person closed it or saved', async () => {
      const user = userEvent.setup();
      renderDialog().unmount();

      const closed = renderDialog();
      await user.type(screen.getByLabelText(/^Decision/), '!');
      await user.click(screen.getByRole('button', { name: 'Cancel' }));
      closed.unmount();

      useApi();
      const saved = renderDialog();
      await user.type(screen.getByLabelText(/^Decision/), '!');
      await user.click(screen.getByRole('button', { name: 'Save decision' }));
      await waitFor(() => {
        expect(saved.onClose).toHaveBeenCalled();
      });
      saved.unmount();
      await Promise.resolve();
      expect(offered()).toHaveLength(0);
    });
  });

  describe('the typed text when the discussion cannot be opened again (UL-378)', () => {
    const TYPED = 'Use PostgreSQL for the main DB, version 18';
    const url = `/api/workspaces/${SLUG}/projects/WEB/decisions`;
    const calls = () => vi.mocked(toast).mock.calls.map(([input]) => input);
    const denied = (status = 403) =>
      HttpResponse.json(
        { statusCode: status, code: 'decision.source_message_forbidden', message: 'x', error: 'x' },
        { status },
      );
    let writeText: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      vi.mocked(toast).mockClear();
      writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    });
    const source = () => ({ ...MESSAGE, id: uuidv7() });
    const save = (user: ReturnType<typeof userEvent.setup>) =>
      user.click(screen.getByRole('button', { name: 'Save decision' }));

    it('is offered after a lost answer and a new opening', async () => {
      const user = userEvent.setup();
      const message = source();
      server.use(http.post(url, () => HttpResponse.error()));
      renderDialog(message);
      await user.type(screen.getByLabelText(/^Decision/), ', version 18');
      await save(user);
      await screen.findByRole('alert');
      await user.click(screen.getByRole('button', { name: 'Cancel' }));

      const again = renderDialog(message);
      expect(screen.getAllByLabelText(/^Decision/).at(-1)).toHaveValue(TYPED);
      again.unmount();
      await waitFor(() => {
        expect(calls()).toHaveLength(1);
      });
      calls()[0]?.action?.onClick();
      expect(writeText).toHaveBeenLastCalledWith(TYPED);
    });

    describe.each([false, true])(
      'the message was edited after a lost answer, thread %s',
      (isThread) => {
        /** Saves without an answer and closes; the message is edited, and the window opened again. */
        async function reopenEdited(typed = '') {
          const user = userEvent.setup();
          const message = source();
          server.use(http.post(url, () => HttpResponse.error()));
          const first = renderDialog(message, { isThread });
          if (typed !== '') await user.type(screen.getByLabelText(/^Decision/), typed);
          await save(user);
          await screen.findByRole('alert');
          await user.click(screen.getByRole('button', { name: 'Cancel' }));
          first.unmount();
          vi.mocked(toast).mockClear();
          return { user, ...renderDialog({ ...message, body: 'Another text' }, { isThread }) };
        }

        it('offers nothing when nobody typed', async () => {
          const { unmount } = await reopenEdited();
          expect(screen.getByLabelText(/^Decision/)).toHaveValue('Use PostgreSQL for the main DB');
          unmount();
          await Promise.resolve();
          expect(calls()).toEqual([]);
        });

        it('offers only the field that was typed in', async () => {
          const { unmount } = await reopenEdited(', version 18');
          unmount();
          await waitFor(() => {
            expect(calls()).toHaveLength(1);
          });
          calls()[0]?.action?.onClick();
          expect(writeText).toHaveBeenLastCalledWith(TYPED);
        });

        it('offers nothing when a second save, still untouched, is refused', async () => {
          const { user, unmount } = await reopenEdited();
          const held = holdAnswer(() => denied());
          server.use(http.post(url, held.handler));
          await save(user);
          await held.asked;
          unmount();
          held.answer();
          await waitFor(() => {
            expect(calls()).toHaveLength(1);
          });
          expect(calls()[0]).not.toHaveProperty('action');
        });
      },
    );

    it.each([
      ['lost', () => HttpResponse.error(), 'The decision may already be saved'],
      ['refused', () => denied(), 'Couldn’t save the decision'],
    ] as const)(
      'is offered once when another opening was taken away during the save: %s',
      async (_what, respond, title) => {
        const user = userEvent.setup();
        const message = source();
        const held = holdAnswer(respond);
        server.use(http.post(url, held.handler));
        const first = renderDialog(message, { isThread: true });
        await user.type(screen.getByLabelText(/^Decision/), ', version 18');
        await save(user);
        await held.asked;
        await user.click(screen.getByRole('button', { name: 'Cancel' }));
        first.unmount();
        renderDialog(message, { isThread: true }).unmount();
        held.answer();
        await waitFor(() => {
          expect(calls()).toHaveLength(1);
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(calls()).toHaveLength(1);
        expect(calls()[0]).toMatchObject({ title, action: { label: 'Copy my text' } });
        calls()[0]?.action?.onClick();
        expect(writeText).toHaveBeenLastCalledWith(TYPED);
      },
    );

    it('is not offered when the thread could be opened again: the text is kept there', async () => {
      const user = userEvent.setup();
      const message = source();
      const held = holdAnswer(() => HttpResponse.error());
      server.use(http.post(url, held.handler));
      renderDialog(message, { isThread: true });
      await user.type(screen.getByLabelText(/^Decision/), ', version 18');
      await save(user);
      await held.asked;
      cleanup();
      const again = renderDialog(message, { isThread: true });
      await user.click(screen.getByRole('button', { name: 'Cancel' }));
      again.unmount();
      held.answer();
      await waitFor(() => {
        expect(calls()).toHaveLength(1);
      });
      expect(calls()[0]?.description).toContain('your text is kept there');
      expect(calls()[0]).not.toHaveProperty('action');
    });

    it.each([
      [403, ', version 18', TYPED],
      [404, ', version 18', TYPED],
      [403, '', null],
    ] as const)(
      'closes the form of a thread when its save answers %i, typed "%s"',
      async (status, typed, copied) => {
        const user = userEvent.setup();
        server.use(http.post(url, () => denied(status)));
        const { onClose, unmount } = renderDialog(source(), { isThread: true });
        if (typed !== '') await user.type(screen.getByLabelText(/^Decision/), typed);
        await save(user);
        await waitFor(() => {
          expect(onClose).toHaveBeenCalledOnce();
        });
        unmount();
        await waitFor(() => {
          expect(calls()).toHaveLength(1);
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(calls()).toHaveLength(1);
        expect(calls()[0]).toMatchObject({ title: 'Couldn’t save the decision' });
        if (copied === null) {
          expect(calls()[0]).not.toHaveProperty('action');
          return;
        }
        calls()[0]?.action?.onClick();
        expect(writeText).toHaveBeenLastCalledWith(copied);
      },
    );

    it('keeps the form of a message open when its save is refused', async () => {
      const user = userEvent.setup();
      server.use(http.post(url, () => denied()));
      const { onClose } = renderDialog(source());
      await save(user);
      expect(await screen.findByRole('alert')).toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();
      expect(calls()).toEqual([]);
    });

    it.each([
      ['taken away', 'refused', () => denied(), 'Couldn’t save the decision'],
      ['taken away', 'lost', () => HttpResponse.error(), 'The decision may already be saved'],
      ['closed', 'refused', () => denied(), 'Couldn’t save the decision'],
      ['closed', 'not found', () => denied(404), 'Couldn’t save the decision'],
    ] as const)(
      'is offered when the window was %s during a save: %s',
      async (how, _what, respond, title) => {
        const user = userEvent.setup();
        const held = holdAnswer(respond);
        server.use(http.post(url, held.handler));
        const { unmount } = renderDialog(source());
        await user.type(screen.getByLabelText(/^Decision/), ', version 18');
        await save(user);
        await held.asked;
        if (how === 'closed') await user.click(screen.getByRole('button', { name: 'Cancel' }));
        unmount();
        await Promise.resolve();
        expect(calls()).toEqual([]);

        held.answer();
        await waitFor(() => {
          expect(calls()).toHaveLength(1);
        });
        const [notice] = calls();
        expect(notice).toMatchObject({ title, action: { label: 'Copy my text' } });
        expect(notice?.description ?? '').not.toContain('kept');
        notice?.action?.onClick();
        expect(writeText).toHaveBeenLastCalledWith(TYPED);
      },
    );

    it('is not offered when strict mode mounts the window twice', async () => {
      const user = userEvent.setup();
      const message = source();
      server.use(http.post(url, () => HttpResponse.error()));
      renderDialog(message);
      await user.type(screen.getByLabelText(/^Decision/), ', version 18');
      await save(user);
      await screen.findByRole('alert');
      await user.click(screen.getByRole('button', { name: 'Cancel' }));

      configure({ reactStrictMode: true });
      onTestFinished(() => {
        configure({ reactStrictMode: false });
      });
      renderDialog(message);
      await Promise.resolve();
      expect(calls()).toEqual([]);
    });

    it('is not the message itself: nothing to copy when nothing was typed', async () => {
      const user = userEvent.setup();
      const held = holdAnswer(() => denied());
      server.use(http.post(url, held.handler));
      const { unmount } = renderDialog(source());
      await save(user);
      await held.asked;
      unmount();
      held.answer();
      await waitFor(() => {
        expect(calls()).toHaveLength(1);
      });
      expect(calls()[0]).toMatchObject({ title: 'Couldn’t save the decision' });
      expect(calls()[0]).not.toHaveProperty('action');
    });
  });

  it('requires a title and a description', async () => {
    const posted = useApi();
    const user = userEvent.setup();
    renderDialog();

    await user.clear(await screen.findByLabelText(/^Decision/));
    await user.clear(screen.getByLabelText(/^Context and reasons/));
    await user.click(screen.getByRole('button', { name: 'Save decision' }));

    expect(await screen.findByText('Enter the decision')).toBeInTheDocument();
    expect(screen.getByText('Describe the context and reasons')).toBeInTheDocument();
    expect(posted()).toBeUndefined();
  });

  it('shows the server refusal and stays open', async () => {
    useApi(403);
    const user = userEvent.setup();
    const { onClose } = renderDialog({ ...MESSAGE, id: uuidv7() });

    await screen.findByLabelText(/^Decision/);
    await user.click(screen.getByRole('button', { name: 'Save decision' }));

    expect(await screen.findByText('Couldn’t save the decision')).toBeInTheDocument();
    expect(
      screen.getByText('This message cannot be saved as a decision of the project.'),
    ).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('an answer after the session ended', () => {
  it.each([
    ['before anyone signs in', false],
    ['after somebody else signed in', true],
  ])('raises no toast %s', async (_name, nextUserSignsIn) => {
    startTestSession();
    useApi();
    const held = holdAnswer(() => HttpResponse.json({ id: 'decision' }, { status: 201 }));
    server.use(http.post(`/api/workspaces/${SLUG}/projects/WEB/decisions`, held.handler));
    const { queryClient } = renderWithApi(
      <SaveDecisionDialog
        workspaceSlug={SLUG}
        projectKey="WEB"
        sourceMessage={{ ...MESSAGE, id: uuidv7() }}
        isShown
        onClose={vi.fn()}
      />,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Save decision' }));
    await held.asked;

    await leaveFromAnotherTab({ nextUserSignsIn });
    held.answer();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });

    expect(toast).not.toHaveBeenCalled();
  });
});

describe('saving again after a lost answer (UL-1037)', () => {
  interface Sent {
    title: string;
    body: string;
    clientRequestId: string;
  }
  type Answer = 'stored' | 'stored, answer lost' | 'not stored, answer lost' | 'forbidden';

  /**
   * An api that keeps decisions by key, as the real one does. The answers are taken in turn, then
   * everything is stored.
   */
  function useDecisionsApi(answers: Answer[]) {
    const sent: Sent[] = [];
    const stored = new Map<string, Sent>();
    const respond = (request: Sent) => {
      const answer = answers.shift() ?? 'stored';
      sent.push(request);
      if (answer === 'not stored, answer lost') return HttpResponse.error();
      const earlier = stored.get(request.clientRequestId);
      if (!earlier && answer === 'forbidden') {
        return HttpResponse.json(
          { statusCode: 403, code: 'decision.write_forbidden', message: 'Forbidden' },
          { status: 403 },
        );
      }
      if (earlier && (earlier.title !== request.title || earlier.body !== request.body)) {
        return HttpResponse.json(
          { statusCode: 409, code: 'decision.client_request_id_reused', message: 'Reused' },
          { status: 409 },
        );
      }
      stored.set(request.clientRequestId, request);
      if (answer === 'stored, answer lost') return HttpResponse.error();
      return HttpResponse.json({ id: 'decision' }, { status: 201 });
    };
    server.use(
      http.post(`/api/workspaces/${SLUG}/projects/WEB/decisions`, async ({ request }) =>
        respond((await request.json()) as Sent),
      ),
    );
    const titles = () => [...stored.values()].map(({ title }) => title);
    return { sent, titles, respond };
  }

  /** As the channel page does it: the window is unmounted when it closes. */
  function Page({
    message,
    onClose,
  }: {
    message: { id: string; body: string };
    onClose: () => void;
  }) {
    const [isOpen, setIsOpen] = useState(true);
    if (!isOpen) {
      return (
        <button
          onClick={() => {
            setIsOpen(true);
          }}
        >
          Open
        </button>
      );
    }
    return (
      <SaveDecisionDialog
        workspaceSlug={SLUG}
        projectKey="WEB"
        sourceMessage={message}
        isShown
        onClose={() => {
          setIsOpen(false);
          onClose();
        }}
      />
    );
  }

  function openDialog(message = { id: uuidv7(), body: 'Use PostgreSQL' }) {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const view = renderWithApi(<Page message={message} onClose={onClose} />, { locale: 'en' });
    const title = () => screen.getByLabelText(/^Decision/);
    return {
      user,
      onClose,
      title,
      queryClient: view.queryClient,
      leave: view.unmount,
      reopen: () => user.click(screen.getByRole('button', { name: 'Open' })),
      save: () => user.click(screen.getByRole('button', { name: 'Save decision' })),
      cancel: () => user.click(screen.getByRole('button', { name: 'Cancel' })),
      retitle: async (text: string) => {
        await user.clear(title());
        await user.type(title(), text);
      },
      closed: () =>
        waitFor(() => {
          expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        }),
    };
  }

  const SAME = /the same text won’t be saved twice/;
  const EDITED = /If it is already saved, this text won’t be/;
  const doubt = () => screen.findByText(SAME);
  const toasts = () => vi.mocked(toast).mock.calls.map(([options]) => options.title);

  beforeEach(() => {
    vi.mocked(toast).mockClear();
    startTestSession();
  });

  it.each(['stored, answer lost', 'not stored, answer lost'] as const)(
    'saves one decision with the second press (%s)',
    async (first) => {
      const api = useDecisionsApi([first]);
      const dialog = openDialog();
      await dialog.save();
      expect(await doubt()).toBeVisible();
      expect(screen.queryByText('Couldn’t save the decision')).not.toBeInTheDocument();

      await dialog.save();
      await dialog.closed();
      expect(api.titles()).toEqual(['Use PostgreSQL']);
      expect(api.sent[1]).toEqual(api.sent[0]);
      expect(toasts()).toEqual(['Decision saved']);
    },
  );

  it('warns about a changed text before it is sent, and takes the warning back', async () => {
    const api = useDecisionsApi(['stored, answer lost']);
    const dialog = openDialog();
    await dialog.save();
    // Both texts are there for the height; the class hides one.
    expect((await doubt()).closest('[data-slot="alert"]')).not.toHaveClass('invisible');
    expect(screen.getByText(EDITED).closest('[data-slot="alert"]')).toHaveClass('invisible');

    await dialog.user.type(dialog.title(), '!');
    expect(screen.getByText(EDITED).closest('[data-slot="alert"]')).not.toHaveClass('invisible');
    expect(screen.getByText(SAME).closest('[data-slot="alert"]')).toHaveClass('invisible');

    // A space at the end is not sent.
    await dialog.user.type(dialog.title(), '{Backspace} ');
    expect(screen.getByText(EDITED).closest('[data-slot="alert"]')).toHaveClass('invisible');
    expect(api.sent).toHaveLength(1);
  });

  it('saves the changed text when the earlier one was not stored', async () => {
    const api = useDecisionsApi(['not stored, answer lost']);
    const dialog = openDialog();
    await dialog.save();
    await doubt();
    await dialog.retitle('Use MySQL');
    await dialog.save();
    await dialog.closed();
    expect(api.titles()).toEqual(['Use MySQL']);
    // The first request comes at last: the key is taken.
    expect(api.respond(api.sent[0]!).status).toBe(409);
    expect(api.titles()).toEqual(['Use MySQL']);
  });

  it('says that the earlier text is stored, and saves another decision only on a new press', async () => {
    const api = useDecisionsApi(['stored, answer lost']);
    const dialog = openDialog();
    await dialog.save();
    await doubt();
    await dialog.retitle('Use MySQL');
    // The clock stands still: a slow machine must not run past the guard.
    const now = performance.now();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(now);
    await dialog.save();

    expect(await screen.findByText('An earlier version is already saved')).toBeVisible();
    expect(dialog.title()).toHaveValue('Use MySQL');
    expect(screen.queryByText(EDITED)).not.toBeInTheDocument();
    // The second press of a double click, validated only after the pause.
    fireEvent.submit(dialog.title().closest('form')!);
    clock.mockReturnValue(now + 1_000);
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(api.titles()).toEqual(['Use PostgreSQL']);
    expect(api.sent).toHaveLength(2);

    await dialog.save();
    await dialog.closed();
    clock.mockRestore();
    expect(api.titles()).toEqual(['Use PostgreSQL', 'Use MySQL']);
  });

  it('keeps the doubt through a refusal of a later try', async () => {
    const api = useDecisionsApi(['not stored, answer lost', 'forbidden']);
    const dialog = openDialog();
    await dialog.save();
    await doubt();
    await dialog.save();
    // Two texts, one of them hidden: the reason goes with the warning.
    expect(await screen.findAllByText('Couldn’t save the decision')).toHaveLength(2);
    expect(screen.getByText(SAME)).toBeVisible();
    await dialog.save();
    await dialog.closed();
    expect(new Set(api.sent.map(({ clientRequestId }) => clientRequestId)).size).toBe(1);
  });

  it('opens again with the text that may be stored, and its key', async () => {
    const api = useDecisionsApi(['stored, answer lost']);
    const dialog = openDialog();
    await dialog.retitle('PostgreSQL it is');
    await dialog.save();
    await doubt();
    await dialog.cancel();
    await dialog.closed();

    await dialog.reopen();
    expect(dialog.title()).toHaveValue('PostgreSQL it is');
    expect(screen.getByText(SAME)).toBeVisible();
    await dialog.save();
    await dialog.closed();
    expect(api.titles()).toEqual(['PostgreSQL it is']);
  });

  it('keeps the height of the form, and the warning while it saves again', async () => {
    // jsdom has no layout: 400 stands for the height of the form without a message.
    const height = vi.spyOn(HTMLFormElement.prototype, 'offsetHeight', 'get').mockReturnValue(400);
    const api = useDecisionsApi(['stored, answer lost']);
    const dialog = openDialog();
    const form = dialog.title().closest('form');
    expect(form).not.toHaveAttribute('style');
    await dialog.save();
    await doubt();
    expect(form).toHaveStyle({ height: '400px' });

    height.mockReturnValue(460);
    const held = holdAnswer(() => api.respond(api.sent[0]!));
    server.use(http.post(`/api/workspaces/${SLUG}/projects/WEB/decisions`, held.handler));
    await dialog.save();
    await held.asked;
    expect(screen.getByText(SAME)).toBeVisible();
    expect(form).toHaveStyle({ height: '400px' });
    held.answer();
    await dialog.closed();
    height.mockRestore();
  });

  it('keeps a message that has to scroll within reach of the keyboard', async () => {
    useDecisionsApi(['not stored, answer lost']);
    const dialog = openDialog();
    await dialog.save();
    await doubt();
    const message = screen.getByRole('group', { name: 'The decision may already be saved' });
    expect(message).toContainElement(screen.getByRole('alert'));
    expect(message).toHaveAttribute('tabindex', '0');
  });

  it('announces a second lost answer too, though the text is the same', async () => {
    useDecisionsApi(['not stored, answer lost', 'not stored, answer lost']);
    const dialog = openDialog();
    await dialog.save();
    await doubt();
    const first = screen.getByRole('alert');
    // Typing does not repeat it.
    await dialog.user.type(dialog.title(), '!');
    expect(screen.getByRole('alert')).toBe(first);

    await dialog.save();
    // A screen reader reads an alert that comes, not one that stays as it was.
    await waitFor(() => {
      expect(first).not.toBeInTheDocument();
    });
    expect(screen.getByRole('alert')).toHaveTextContent(EDITED);
  });

  it('keeps the height of a form opened while the save is running', async () => {
    const held = holdAnswer(() => HttpResponse.error());
    server.use(http.post(`/api/workspaces/${SLUG}/projects/WEB/decisions`, held.handler));
    const dialog = openDialog();
    await dialog.save();
    await held.asked;
    await dialog.cancel();
    const height = vi.spyOn(HTMLFormElement.prototype, 'offsetHeight', 'get').mockReturnValue(400);
    await dialog.reopen();
    held.answer();
    await doubt();
    expect(dialog.title().closest('form')).toHaveStyle({ height: '400px' });
    height.mockRestore();
  });

  it('sends at once when the browser is taken for offline, and never later by itself', async () => {
    onlineManager.setOnline(false);
    onTestFinished(() => {
      onlineManager.setOnline(true);
    });
    const api = useDecisionsApi([]);
    const dialog = openDialog();
    await dialog.save();
    await dialog.closed();
    expect(api.titles()).toEqual(['Use PostgreSQL']);
  });

  it('starts anew after a refusal that was seen', async () => {
    const api = useDecisionsApi(['forbidden']);
    const dialog = openDialog();
    await dialog.retitle('PostgreSQL it is');
    await dialog.save();
    expect(await screen.findByText('Couldn’t save the decision')).toBeVisible();
    expect(screen.queryByText(SAME)).not.toBeInTheDocument();
    await dialog.cancel();
    await dialog.reopen();
    expect(dialog.title()).toHaveValue('Use PostgreSQL');
    expect(screen.queryByText('Couldn’t save the decision')).not.toBeInTheDocument();
    expect(api.titles()).toEqual([]);
  });

  it('saves a separate decision at once from a window opened again', async () => {
    const api = useDecisionsApi([]);
    const dialog = openDialog();
    // The clock stands still: however fast the person is.
    const clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now());
    onTestFinished(() => {
      clock.mockRestore();
    });
    for (const count of [1, 2, 3]) {
      await dialog.save();
      await dialog.closed();
      expect(api.sent).toHaveLength(count);
      await dialog.reopen();
    }
    expect(api.titles()).toHaveLength(3);
  });

  it('saves once for two presses before the first is validated', async () => {
    const api = useDecisionsApi([]);
    const dialog = openDialog();
    const form = dialog.title().closest('form')!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    await dialog.closed();
    await waitFor(() => {
      expect(dialog.queryClient.isMutating()).toBe(0);
    });
    expect(api.sent).toHaveLength(1);
  });

  it('does not save for Enter held down', () => {
    useDecisionsApi([]);
    const dialog = openDialog();
    // `false`: the default action, the submit, is prevented.
    expect(fireEvent.keyDown(dialog.title(), { key: 'Enter', repeat: true })).toBe(false);
  });

  it('cannot be submitted while the window closes', () => {
    holdExitAnimation();
    const window = (isShown: boolean) => (
      <SaveDecisionDialog
        workspaceSlug={SLUG}
        projectKey="WEB"
        sourceMessage={MESSAGE}
        isShown={isShown}
        onClose={vi.fn()}
      />
    );
    const { rerender } = renderWithApi(window(true), { locale: 'en' });
    const button = screen.getByRole('button', { name: 'Save decision' });
    expect(button).toBeEnabled();
    rerender(window(false));
    expect(button).toBeInTheDocument();
    expect(button).toBeDisabled();
  });

  it('leaves the window of another message alone', async () => {
    const api = useDecisionsApi(['stored, answer lost']);
    const first = openDialog();
    await first.save();
    await doubt();
    await first.cancel();
    first.leave();

    const second = openDialog({ id: uuidv7(), body: 'Deploy on Fridays' });
    expect(second.title()).toHaveValue('Deploy on Fridays');
    expect(screen.queryByText(SAME)).not.toBeInTheDocument();
    await second.save();
    await second.closed();
    expect(api.sent[1]?.clientRequestId).not.toBe(api.sent[0]?.clientRequestId);
  });

  describe('a window closed before the answer', () => {
    async function closeWhileSaving(respond: () => Response) {
      const held = holdAnswer(respond);
      server.use(http.post(`/api/workspaces/${SLUG}/projects/WEB/decisions`, held.handler));
      const dialog = openDialog();
      await dialog.retitle('PostgreSQL it is');
      await dialog.save();
      await held.asked;
      expect(dialog.title()).toHaveAttribute('readonly');
      await dialog.cancel();
      await dialog.closed();
      return { dialog, answer: held.answer };
    }
    const error = (status: number, code: string) => () =>
      HttpResponse.json({ statusCode: status, code, message: 'No' }, { status });

    it.each([
      ['lost', () => HttpResponse.error(), 'The decision may already be saved'],
      ['refused', error(403, 'decision.write_forbidden'), 'Couldn’t save the decision'],
      [
        'a stored earlier version',
        error(409, 'decision.client_request_id_reused'),
        'An earlier version is already saved',
      ],
    ])('tells of an answer that is %s and keeps the text', async (_name, respond, told) => {
      const { dialog, answer } = await closeWhileSaving(respond);
      answer();
      await waitFor(() => {
        expect(toasts()).toEqual([told]);
      });
      await dialog.reopen();
      expect(dialog.title()).toHaveValue('PostgreSQL it is');
      expect(screen.getAllByText(told)[0]).toBeInTheDocument();
    });

    it('ignores a press right after a 409 in the window opened again', async () => {
      const { dialog, answer } = await closeWhileSaving(
        error(409, 'decision.client_request_id_reused'),
      );
      await dialog.reopen();
      const api = useDecisionsApi([]);
      // The clock stands still: a slow machine must not run past the guard.
      const now = performance.now();
      const clock = vi.spyOn(performance, 'now').mockReturnValue(now);
      answer();
      expect(await screen.findByText('An earlier version is already saved')).toBeVisible();
      await dialog.save();
      expect(dialog.queryClient.isMutating()).toBe(0);
      expect(api.sent).toEqual([]);

      clock.mockReturnValue(now + 1_000);
      await dialog.save();
      await dialog.closed();
      clock.mockRestore();
      expect(api.titles()).toEqual(['PostgreSQL it is']);
    });

    it('shows the save still running when opened again, and closes with it', async () => {
      const { dialog, answer } = await closeWhileSaving(() =>
        HttpResponse.json({ id: 'decision' }, { status: 201 }),
      );
      await dialog.reopen();
      expect(dialog.title()).toHaveValue('PostgreSQL it is');
      expect(dialog.title()).toHaveAttribute('readonly');
      answer();
      await dialog.closed();
      expect(toasts()).toEqual(['Decision saved']);
      expect(dialog.onClose).toHaveBeenCalledTimes(2);

      await dialog.reopen();
      expect(dialog.title()).toHaveValue('Use PostgreSQL');
    });

    it('says a failure once: in the window opened again', async () => {
      const { dialog, answer } = await closeWhileSaving(() => HttpResponse.error());
      await dialog.reopen();
      answer();
      expect(await doubt()).toBeVisible();
      expect(toasts()).toEqual([]);
    });
  });

  it('forgets the save with the session', async () => {
    const api = useDecisionsApi(['stored, answer lost']);
    const dialog = openDialog();
    await dialog.retitle('A secret');
    await dialog.save();
    await doubt();
    await dialog.cancel();
    await leaveFromAnotherTab({ nextUserSignsIn: true });
    await dialog.reopen();
    expect(dialog.title()).toHaveValue('Use PostgreSQL');
    await dialog.save();
    await dialog.closed();
    expect(api.sent[1]?.clientRequestId).not.toBe(api.sent[0]?.clientRequestId);
  });

  it('sends nothing offline, now or after the connection is back', async () => {
    const api = useDecisionsApi([]);
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const dialog = openDialog();
    await dialog.save();
    expect(await screen.findByText('Couldn’t save the decision')).toBeVisible();
    expect(screen.queryByText(SAME)).not.toBeInTheDocument();
    online.mockRestore();
    window.dispatchEvent(new Event('online'));
    await waitFor(() => {
      expect(dialog.queryClient.isMutating()).toBe(0);
    });
    expect(api.sent).toEqual([]);
  });
});
