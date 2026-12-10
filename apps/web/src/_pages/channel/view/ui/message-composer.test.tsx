import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { MESSAGE_BODY_MAX_LENGTH } from '@app/contracts';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { createQueryClient } from '@/shared/api';
import { messagesQueryKey } from '../model/messages';
import { resetComposerDrafts } from '../model/composer-drafts';
import { MessageComposer } from './message-composer';

const CHANNEL_A = '00000000-0000-7000-8000-000000000001';
const CHANNEL_B = '00000000-0000-7000-8000-000000000002';

function view(channelId: string, isArchived = false, onSend?: () => void, channelName = 'general') {
  return (
    <MessageComposer
      channelId={channelId}
      channelName={channelName}
      isArchived={isArchived}
      onSend={onSend}
    />
  );
}

function ChannelSwitch() {
  const [channelId, setChannelId] = useState(CHANNEL_A);
  return (
    <>
      <button
        type="button"
        onClick={() => {
          setChannelId(CHANNEL_A);
        }}
      >
        Switch to A
      </button>
      <button
        type="button"
        onClick={() => {
          setChannelId(CHANNEL_B);
        }}
      >
        Switch to B
      </button>
      <button
        type="button"
        onClick={() => {
          setChannelId(CHANNEL_A);
        }}
      >
        A
      </button>
      <button
        type="button"
        onClick={() => {
          setChannelId(CHANNEL_B);
        }}
      >
        B
      </button>
      <MessageComposer channelId={channelId} channelName="test" isArchived={false} />
    </>
  );
}

/** Unmounts and remounts the channel A composer, like leaving the channel and coming back. */
function Toggle() {
  const [shown, setShown] = useState(true);
  return (
    <>
      <button
        type="button"
        onClick={() => {
          setShown((value) => !value);
        }}
      >
        Toggle
      </button>
      {shown ? view(CHANNEL_A) : null}
    </>
  );
}

describe('MessageComposer', () => {
  beforeEach(() => {
    resetComposerDrafts();
  });

  it('renders a labelled textarea and a send button', () => {
    renderWithApi(view(CHANNEL_A));
    expect(screen.getByLabelText('Message')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument();
  });

  it('sends the draft on Enter and clears it', async () => {
    const posts: string[] = [];
    server.use(
      http.post(`*/api/channels/${CHANNEL_A}/messages`, async ({ request }) => {
        const body = (await request.json()) as { body: string };
        posts.push(body.body);
        return HttpResponse.json(
          {
            id: 'msg-1',
            seq: '1',
            channelId: CHANNEL_A,
            authorId: 'user',
            clientMsgId: 'id',
            body: body.body,
            createdAt: new Date().toISOString(),
          },
          { status: 201 },
        );
      }),
    );
    const user = userEvent.setup();
    const onSend = vi.fn();
    renderWithApi(view(CHANNEL_A, false, onSend));

    const textarea = screen.getByLabelText('Message');
    await user.type(textarea, 'Hello');
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(posts).toHaveLength(1);
      expect(posts[0]).toBe('Hello');
      expect(textarea).toHaveValue('');
      expect(onSend).toHaveBeenCalledTimes(1);
    });
  });

  it('inserts a newline on Shift+Enter instead of sending', async () => {
    const posts: string[] = [];
    server.use(
      http.post(`*/api/channels/${CHANNEL_A}/messages`, async ({ request }) => {
        const body = (await request.json()) as { body: string };
        posts.push(body.body);
        return HttpResponse.json({ statusCode: 400 }, { status: 400 });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(view(CHANNEL_A));

    const textarea = screen.getByLabelText('Message');
    await user.type(textarea, 'Hello');
    await user.keyboard('{Shift>}{Enter}{/Shift}');

    expect(textarea).toHaveValue('Hello\n');
    expect(screen.queryByRole('button', { name: 'Send' })).toBeEnabled();
    expect(posts).toHaveLength(0);
  });

  it('does not send when Enter is pressed during IME composition', async () => {
    const posts: string[] = [];
    server.use(
      http.post(`*/api/channels/${CHANNEL_A}/messages`, async ({ request }) => {
        const body = (await request.json()) as { body: string };
        posts.push(body.body);
        return HttpResponse.json({ statusCode: 400 }, { status: 400 });
      }),
    );
    renderWithApi(view(CHANNEL_A));

    const textarea = screen.getByLabelText('Message');
    fireEvent.input(textarea, { target: { value: 'Hello' } });
    fireEvent.keyDown(textarea, { key: 'Enter', isComposing: true });

    expect(textarea).toHaveValue('Hello');
    await waitFor(() => {
      expect(posts).toHaveLength(0);
    });

    // Without the composition guard the same Enter would have produced a POST.
    fireEvent.keyDown(textarea, { key: 'Enter', isComposing: false });
    await waitFor(() => {
      expect(posts).toHaveLength(1);
    });
    expect(posts[0]).toBe('Hello');
  });

  it('does not send on the Safari IME confirm Enter (keyCode 229)', () => {
    const posts: string[] = [];
    server.use(
      http.post(`*/api/channels/${CHANNEL_A}/messages`, async ({ request }) => {
        const body = (await request.json()) as { body: string };
        posts.push(body.body);
        return HttpResponse.json({ statusCode: 400 }, { status: 400 });
      }),
    );
    renderWithApi(view(CHANNEL_A));

    const textarea = screen.getByLabelText('Message');
    fireEvent.input(textarea, { target: { value: '日本' } });
    const notPrevented = fireEvent.keyDown(textarea, {
      key: 'Enter',
      keyCode: 229,
      isComposing: false,
    });

    expect(notPrevented).toBe(true);
    expect(textarea).toHaveValue('日本');
    expect(posts).toHaveLength(0);
  });

  it('does not send an empty or whitespace-only message', async () => {
    const posts: string[] = [];
    server.use(
      http.post(`*/api/channels/${CHANNEL_A}/messages`, async ({ request }) => {
        const body = (await request.json()) as { body: string };
        posts.push(body.body);
        return HttpResponse.json({}, { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(view(CHANNEL_A));

    const textarea = screen.getByLabelText('Message');
    fireEvent.change(textarea, { target: { value: '   ' } });
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await user.keyboard('{Enter}');

    expect(posts).toHaveLength(0);
  });

  it('does not send a message over the length limit and shows an error', async () => {
    const posts: string[] = [];
    server.use(
      http.post(`*/api/channels/${CHANNEL_A}/messages`, async ({ request }) => {
        const body = (await request.json()) as { body: string };
        posts.push(body.body);
        return HttpResponse.json({}, { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(view(CHANNEL_A));

    const textarea = screen.getByLabelText('Message');
    const tooLong = 'a'.repeat(MESSAGE_BODY_MAX_LENGTH + 1);
    fireEvent.change(textarea, { target: { value: tooLong } });

    expect(textarea).toHaveValue(tooLong);
    expect(screen.getByText(/Shorten the message/)).toBeInTheDocument();
    expect(textarea).toHaveAttribute('aria-invalid', 'true');

    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(posts).toHaveLength(0);
  });

  it('shows a sending indicator without blocking the button, so a new message can be sent while one is pending', async () => {
    const posts: string[] = [];
    let releasePost = () => {};
    const postHeld = new Promise<void>((resolve) => {
      releasePost = resolve;
    });
    server.use(
      http.post(`*/api/channels/${CHANNEL_A}/messages`, async ({ request }) => {
        const body = (await request.json()) as { body: string };
        posts.push(body.body);
        await postHeld;
        return HttpResponse.json(
          {
            id: 'msg-1',
            seq: '1',
            channelId: CHANNEL_A,
            authorId: 'user',
            clientMsgId: 'id-1',
            body: body.body,
            createdAt: new Date().toISOString(),
          },
          { status: 201 },
        );
      }),
    );
    const user = userEvent.setup();
    renderWithApi(view(CHANNEL_A));

    const textarea = screen.getByLabelText('Message');
    await user.type(textarea, 'First');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    // The button shows the sending state.
    const sendButton = screen.getByRole('button', { name: 'Sending…' });
    expect(sendButton).toHaveAttribute('data-loading', 'true');

    // It becomes clickable again as soon as a new draft is typed, because loading no longer
    // blocks the submit: the button is disabled only by sendDisabled.
    await user.type(textarea, 'Second');
    expect(sendButton).not.toBeDisabled();
    await user.click(sendButton);

    await waitFor(() => {
      expect(posts).toEqual(['First', 'Second']);
    });

    releasePost();
  });

  it('shows the character counter from 3200 and turns red past 4000', () => {
    renderWithApi(view(CHANNEL_A));

    const textarea = screen.getByLabelText('Message');
    fireEvent.change(textarea, { target: { value: 'a'.repeat(3199) } });
    expect(screen.queryByText(`3199/${String(MESSAGE_BODY_MAX_LENGTH)}`)).not.toBeInTheDocument();

    fireEvent.change(textarea, { target: { value: 'a'.repeat(3200) } });
    const counter = screen.getByText(`3200/${String(MESSAGE_BODY_MAX_LENGTH)}`);
    expect(counter).toBeInTheDocument();

    fireEvent.change(textarea, { target: { value: 'a'.repeat(MESSAGE_BODY_MAX_LENGTH + 1) } });
    const overCounter = screen.getByText(
      `${String(MESSAGE_BODY_MAX_LENGTH + 1)}/${String(MESSAGE_BODY_MAX_LENGTH)}`,
    );
    expect(overCounter).toHaveClass('text-danger');
  });

  it('keeps independent drafts per channel', async () => {
    const user = userEvent.setup();
    renderWithApi(<ChannelSwitch />);

    const textarea = screen.getByLabelText('Message');
    fireEvent.change(textarea, { target: { value: 'Draft A' } });
    await user.click(screen.getByRole('button', { name: 'Switch to B' }));
    expect(textarea).toHaveValue('');
    fireEvent.change(textarea, { target: { value: 'Draft B' } });
    await user.click(screen.getByRole('button', { name: 'Switch to A' }));
    expect(textarea).toHaveValue('Draft A');
  });

  it('clears only the draft of the channel that sent a message', async () => {
    server.use(
      http.post(`*/api/channels/${CHANNEL_A}/messages`, () =>
        HttpResponse.json(
          {
            id: 'msg',
            seq: '1',
            channelId: CHANNEL_A,
            authorId: 'user',
            clientMsgId: 'id',
            body: 'A',
            createdAt: new Date().toISOString(),
          },
          { status: 201 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<ChannelSwitch />);

    const textarea = screen.getByLabelText('Message');
    fireEvent.change(textarea, { target: { value: 'A' } });
    await user.click(screen.getByRole('button', { name: 'B' }));
    fireEvent.change(textarea, { target: { value: 'B' } });
    await user.click(screen.getByRole('button', { name: 'A' }));
    await user.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(textarea).toHaveValue(''));
    await user.click(screen.getByRole('button', { name: 'B' }));
    expect(textarea).toHaveValue('B');
  });

  it('clears the draft immediately on submit and keeps a later draft when a late answer arrives', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let answered = false;
    server.use(
      http.post(`*/api/channels/${CHANNEL_A}/messages`, async ({ request }) => {
        const body = (await request.json()) as { clientMsgId: string; body: string };
        await held;
        answered = true;
        return HttpResponse.json(
          {
            id: 'msg-late',
            seq: '1',
            channelId: CHANNEL_A,
            authorId: 'user',
            clientMsgId: body.clientMsgId,
            body: body.body,
            createdAt: new Date().toISOString(),
          },
          { status: 201 },
        );
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<Toggle />);

    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'first' } });
    await user.click(screen.getByRole('button', { name: 'Send' }));
    // The draft clears at once for the optimistic row.
    expect(screen.getByLabelText('Message')).toHaveValue('');

    // Leave the channel while the send is in flight, come back and start another message.
    await user.click(screen.getByRole('button', { name: 'Toggle' }));
    await user.click(screen.getByRole('button', { name: 'Toggle' }));
    const reopened = screen.getByLabelText('Message');
    fireEvent.change(reopened, { target: { value: 'second' } });

    release();
    await waitFor(() => {
      expect(answered).toBe(true);
    });
    // Give the late success time to run its cache and draft updates.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(screen.getByLabelText('Message')).toHaveValue('second');
  });

  it('clears the draft immediately even when the send later fails', async () => {
    server.use(http.post(`*/api/channels/${CHANNEL_A}/messages`, () => HttpResponse.error()));
    const user = userEvent.setup();
    renderWithApi(view(CHANNEL_A));

    const textarea = screen.getByLabelText('Message');
    fireEvent.change(textarea, { target: { value: 'Once' } });
    await user.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => {
      expect(textarea).toHaveValue('');
    });
  });

  it('starts a new clientMsgId after the text changes', async () => {
    const keys: string[] = [];
    server.use(
      http.post(`*/api/channels/${CHANNEL_A}/messages`, async ({ request }) => {
        const body = (await request.json()) as { clientMsgId: string; body: string };
        keys.push(body.clientMsgId);
        return HttpResponse.json(
          {
            id: `msg-${String(keys.length)}`,
            seq: String(keys.length),
            channelId: CHANNEL_A,
            authorId: 'user',
            clientMsgId: body.clientMsgId,
            body: body.body,
            createdAt: new Date().toISOString(),
          },
          { status: 201 },
        );
      }),
    );
    const user = userEvent.setup();
    // The composer is tested in isolation, but useSendMessage only confirms a pending row once
    // the canonical copy is visible in the feed cache (UL-193). Seed an empty page so the POST
    // ACK is found and the row settles before the second send.
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(messagesQueryKey(CHANNEL_A), {
      pages: [{ messages: [], hasMore: false }],
      pageParams: [null],
    });
    renderWithApi(view(CHANNEL_A), { queryClient });

    const textarea = screen.getByLabelText('Message');
    fireEvent.change(textarea, { target: { value: 'Once' } });
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(keys).toHaveLength(1);
      expect(textarea).toHaveValue('');
    });

    fireEvent.change(textarea, { target: { value: 'Once more' } });
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(keys).toHaveLength(2);
    });
    expect(keys[1]).not.toBe(keys[0]);
  });

  it('applies bold formatting from the toolbar and restores focus', async () => {
    const user = userEvent.setup();
    renderWithApi(view(CHANNEL_A));

    const textarea = screen.getByLabelText<HTMLTextAreaElement>('Message');
    fireEvent.change(textarea, { target: { value: 'Hello world' } });
    textarea.setSelectionRange(6, 11);

    const bold = screen.getByRole('button', { name: 'Bold' });
    await user.click(bold);

    expect(textarea).toHaveValue('Hello **world**');
    expect(document.activeElement).toBe(textarea);
    expect(textarea.selectionStart).toBe(8);
    expect(textarea.selectionEnd).toBe(13);
  });

  it('applies list, link and code formatting from the toolbar', async () => {
    const user = userEvent.setup();
    renderWithApi(view(CHANNEL_A));

    const textarea = screen.getByLabelText<HTMLTextAreaElement>('Message');
    fireEvent.change(textarea, { target: { value: 'one\ntwo' } });
    textarea.setSelectionRange(0, 7);

    await user.click(screen.getByRole('button', { name: 'List' }));
    expect(textarea).toHaveValue('- one\n- two');

    fireEvent.change(textarea, { target: { value: 'docs' } });
    textarea.setSelectionRange(0, 4);
    await user.click(screen.getByRole('button', { name: 'Link' }));
    expect(textarea).toHaveValue('[docs]()');

    fireEvent.change(textarea, { target: { value: 'code' } });
    textarea.setSelectionRange(0, 4);
    await user.click(screen.getByRole('button', { name: 'Code' }));
    expect(textarea).toHaveValue('`code`');
  });

  it('activates toolbar buttons by keyboard and formats', async () => {
    const user = userEvent.setup();
    renderWithApi(view(CHANNEL_A));

    const textarea = screen.getByLabelText<HTMLTextAreaElement>('Message');
    fireEvent.change(textarea, { target: { value: 'text' } });
    textarea.setSelectionRange(0, 4);

    const bold = screen.getByRole('button', { name: 'Bold' });
    await user.tab();
    expect(bold).toHaveFocus();
    await user.keyboard(' ');

    expect(textarea).toHaveValue('**text**');
    expect(document.activeElement).toBe(textarea);
  });

  it('disables the field, toolbar and submit for an archived channel', () => {
    renderWithApi(view(CHANNEL_A, true));

    expect(screen.getByLabelText('Message')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Bold' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'List' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Link' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Code' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });

  it('grows with content up to the max height, then enables overflow', () => {
    let scrollHeight = 40;
    const heightSpy = vi
      .spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
      .mockImplementation(() => scrollHeight);
    renderWithApi(view(CHANNEL_A));

    const textarea = screen.getByLabelText<HTMLTextAreaElement>('Message');
    act(() => {
      scrollHeight = 80;
      fireEvent.input(textarea, { target: { value: 'some text' } });
    });
    expect(textarea.style.height).toBe('80px');
    expect(textarea.style.overflowY).toBe('hidden');

    act(() => {
      scrollHeight = 200;
      fireEvent.input(textarea, { target: { value: 'a lot of text' } });
    });
    expect(textarea.style.height).toBe('160px');
    expect(textarea.style.overflowY).toBe('auto');

    heightSpy.mockRestore();
  });

  it('uses keyboard shortcuts to format text', async () => {
    const user = userEvent.setup();
    renderWithApi(view(CHANNEL_A));

    const textarea = screen.getByLabelText<HTMLTextAreaElement>('Message');
    fireEvent.change(textarea, { target: { value: 'bold link code' } });
    textarea.focus();
    textarea.setSelectionRange(0, 4);

    await user.keyboard('{Control>}b{/Control}');
    expect(textarea).toHaveValue('**bold** link code');

    textarea.setSelectionRange(9, 13);
    await user.keyboard('{Control>}k{/Control}');
    expect(textarea).toHaveValue('**bold** [link]() code');
  });

  it('adds the list shortcut with Ctrl+Shift+8 on US layouts', async () => {
    const user = userEvent.setup();
    renderWithApi(view(CHANNEL_A));

    const textarea = screen.getByLabelText<HTMLTextAreaElement>('Message');
    fireEvent.change(textarea, { target: { value: 'one\ntwo' } });
    textarea.focus();
    textarea.setSelectionRange(0, 7);

    await user.keyboard('{Control>}{Shift>}*{/Shift}{/Control}');
    expect(textarea).toHaveValue('- one\n- two');
  });

  it('shows the channel name in the placeholder', () => {
    renderWithApi(view(CHANNEL_A, false, undefined, '# general'));
    expect(screen.getByPlaceholderText('Message in # general')).toBeInTheDocument();
  });

  it('marks the active toolbar button and clears the active state on typing', async () => {
    const user = userEvent.setup();
    renderWithApi(view(CHANNEL_A));

    const textarea = screen.getByLabelText<HTMLTextAreaElement>('Message');
    fireEvent.change(textarea, { target: { value: 'text' } });
    textarea.setSelectionRange(0, 4);

    const bold = screen.getByRole('button', { name: 'Bold' });
    await user.click(bold);

    expect(bold).toHaveAttribute('aria-pressed', 'true');

    await user.type(textarea, 'x');
    expect(bold).toHaveAttribute('aria-pressed', 'false');
  });

  it('unwraps bold when the button is pressed again and clears its pressed state', async () => {
    const user = userEvent.setup();
    renderWithApi(view(CHANNEL_A));

    const textarea = screen.getByLabelText<HTMLTextAreaElement>('Message');
    fireEvent.change(textarea, { target: { value: 'text' } });
    textarea.setSelectionRange(0, 4);

    const bold = screen.getByRole('button', { name: 'Bold' });
    await user.click(bold);
    expect(textarea).toHaveValue('**text**');
    expect(bold).toHaveAttribute('aria-pressed', 'true');

    await user.click(bold);
    expect(textarea).toHaveValue('text');
    expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe('text');
    expect(bold).toHaveAttribute('aria-pressed', 'false');
  });

  it('formats a partial multi-line selection as a list of whole lines', async () => {
    const user = userEvent.setup();
    renderWithApi(view(CHANNEL_A));

    const textarea = screen.getByLabelText<HTMLTextAreaElement>('Message');
    fireEvent.change(textarea, { target: { value: 'first\nsecond' } });
    textarea.setSelectionRange(2, 8);

    await user.click(screen.getByRole('button', { name: 'List' }));

    expect(textarea).toHaveValue('- first\n- second');
  });

  describe('mentions (UL-253)', () => {
    const ADA = '019a8f00-0000-7000-8000-00000000000a';
    const ANN = '019a8f00-0000-7000-8000-00000000000b';
    const ME = '019a8f00-0000-7000-8000-00000000000c';
    const candidates = [
      { userId: ADA, name: 'Ада Лавлейс' },
      { userId: ANN, name: 'Анна Иванова' },
      { userId: ME, name: 'Алекс' },
    ];

    function withMentions() {
      return (
        <MessageComposer
          channelId={CHANNEL_A}
          channelName="general"
          isArchived={false}
          mentionCandidates={candidates}
          selfId={ME}
        />
      );
    }

    function capturePosts() {
      const posts: string[] = [];
      server.use(
        http.post(`*/api/channels/${CHANNEL_A}/messages`, async ({ request }) => {
          const body = (await request.json()) as { body: string };
          posts.push(body.body);
          return HttpResponse.json(
            {
              id: 'msg-1',
              seq: '1',
              channelId: CHANNEL_A,
              authorId: ME,
              clientMsgId: 'id',
              body: body.body,
              createdAt: new Date().toISOString(),
            },
            { status: 201 },
          );
        }),
      );
      return posts;
    }

    it('opens the list on @, narrows it while typing, and never offers the author', async () => {
      const user = userEvent.setup();
      renderWithApi(withMentions());
      const textarea = screen.getByRole('combobox', { name: 'Message' });

      await user.type(textarea, '@');
      expect(textarea).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
        '@Ада Лавлейс',
        '@Анна Иванова',
        expect.stringContaining('@here'),
      ]);

      await user.type(textarea, 'Ан');
      expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
        '@Анна Иванова',
      ]);
    });

    it('picks with the arrows and Enter without sending, then sends <@userId>', async () => {
      const posts = capturePosts();
      const user = userEvent.setup();
      renderWithApi(withMentions());
      const textarea = screen.getByRole('combobox', { name: 'Message' });

      await user.type(textarea, 'привет @А');
      await user.keyboard('{ArrowDown}');
      expect(screen.getAllByRole('option')[1]).toHaveAttribute('aria-selected', 'true');
      expect(textarea).toHaveAttribute(
        'aria-activedescendant',
        screen.getAllByRole('option')[1]!.id,
      );
      await user.keyboard('{Enter}');

      expect(textarea).toHaveValue('привет @Анна Иванова ');
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      expect(posts).toEqual([]);

      await user.type(textarea, 'как дела?');
      await user.keyboard('{Enter}');
      await waitFor(() => {
        expect(posts).toEqual([`привет <@${ANN}> как дела?`]);
      });
    });

    it('inserts on click and sends @here as <!here>', async () => {
      const posts = capturePosts();
      const user = userEvent.setup();
      renderWithApi(withMentions());
      const textarea = screen.getByRole('combobox', { name: 'Message' });

      await user.type(textarea, '@he');
      await user.click(screen.getByRole('option', { name: /@here/ }));
      expect(textarea).toHaveValue('@here ');
      await user.keyboard('{Enter}');

      await waitFor(() => {
        expect(posts).toEqual(['<!here>']);
      });
    });

    it('closes the list on Escape and keeps the text', async () => {
      const user = userEvent.setup();
      renderWithApi(withMentions());
      const textarea = screen.getByRole('combobox', { name: 'Message' });

      await user.type(textarea, '@Ад');
      await user.keyboard('{Escape}');

      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      expect(textarea).toHaveAttribute('aria-expanded', 'false');
      expect(textarea).toHaveValue('@Ад');
    });

    it('sends a name typed by hand as plain text', async () => {
      const posts = capturePosts();
      const user = userEvent.setup();
      renderWithApi(withMentions());
      const textarea = screen.getByRole('combobox', { name: 'Message' });

      await user.type(textarea, '@Ада Лавлейс{Escape} привет');
      await user.keyboard('{Enter}');

      await waitFor(() => {
        expect(posts).toEqual(['@Ада Лавлейс привет']);
      });
    });

    it('does not take keys while an IME composes', () => {
      renderWithApi(withMentions());
      const textarea = screen.getByRole('combobox', { name: 'Message' });
      fireEvent.change(textarea, { target: { value: '@', selectionStart: 1 } });
      fireEvent.focus(textarea);

      fireEvent.keyDown(textarea, { key: 'Enter', isComposing: true });

      expect(textarea).toHaveValue('@');
    });
  });
});
