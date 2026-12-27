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

/**
 * The test S3 answers CORS like the real one (UL-274, `-s3.allowedOrigins`): the PUT goes
 * through XMLHttpRequest (UL-270), and jsdom's XHR sends a preflight to the other origin first
 * and drops an answer without `Access-Control-Allow-Origin` as a network error.
 */
const S3_CORS = { 'Access-Control-Allow-Origin': '*' };

function s3Response(
  status: number,
  body: string | null = null,
  headers: Record<string, string> = {},
) {
  return new HttpResponse(body, { status, headers: { ...S3_CORS, ...headers } });
}

beforeEach(() => {
  server.use(
    http.options(
      'https://files.example.test/*',
      () =>
        new HttpResponse(null, {
          status: 204,
          headers: {
            ...S3_CORS,
            'Access-Control-Allow-Methods': 'PUT',
            'Access-Control-Allow-Headers': 'Content-Type',
          },
        }),
    ),
  );
});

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

  it('fits an unsent draft again when only the width changed (UL-855)', async () => {
    let scrollHeight = 44;
    let width = 600;
    let resize = () => {};
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => scrollHeight);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(() => width);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          resize = () => {
            callback([], this as never);
          };
        }
        observe() {}
        disconnect() {}
      },
    );
    try {
      const user = userEvent.setup();
      renderWithApi(view(CHANNEL_A));
      const input = screen.getByLabelText('Message');
      await user.type(input, 'draft');
      expect(input).toHaveStyle({ height: '44px' });

      // The phone is turned: the same text takes two lines more.
      scrollHeight = 92;
      width = 340;
      resize();
      expect(input).toHaveStyle({ height: '92px' });

      // Its own new height is no reason to measure again.
      scrollHeight = 44;
      resize();
      expect(input).toHaveStyle({ height: '92px' });
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  // UL-855: the floor of the height is CSS (44 px on a narrow screen, 60 px on a wide one).
  it('starts as one row and sets the measured height without a floor of its own', () => {
    const heightSpy = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(44);
    renderWithApi(view(CHANNEL_A));

    const textarea = screen.getByLabelText<HTMLTextAreaElement>('Message');
    expect(textarea).toHaveAttribute('rows', '1');
    expect(textarea.style.height).toBe('44px');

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

  it('takes files handed over through addFilesRef into the same queue (UL-271)', async () => {
    server.use(
      http.post('*/api/files/upload-url', () =>
        HttpResponse.json({ code: 'file.upload_forbidden' }, { status: 403 }),
      ),
    );
    const addFilesRef: { current: ((files: Iterable<File>) => void) | null } = { current: null };
    renderWithApi(
      <MessageComposer
        channelId={CHANNEL_A}
        channelName="general"
        isArchived={false}
        addFilesRef={addFilesRef}
      />,
    );
    expect(addFilesRef.current).toBeTypeOf('function');

    act(() => {
      addFilesRef.current?.([new File(['x'], 'dropped.png', { type: 'image/png' })]);
    });

    const list = await screen.findByRole('list', { name: 'Attached files' });
    expect(list).toHaveTextContent('dropped.png');
  });

  it('uploads a picked file straight to the store and lists it with its size', async () => {
    const user = userEvent.setup();
    const fileId = '00000000-0000-7000-8000-00000000000f';
    const put = vi.fn();
    server.use(
      http.post('*/api/files/upload-url', async ({ request }) => {
        const body = (await request.json()) as { name: string; size: number; mime: string };
        expect(body).toMatchObject({ channelId: CHANNEL_A, name: 'notes.txt', mime: 'text/plain' });
        return HttpResponse.json(
          {
            file: {
              id: fileId,
              channelId: CHANNEL_A,
              uploaderId: '00000000-0000-7000-8000-000000000002',
              name: body.name,
              size: body.size,
              mime: body.mime,
              status: 'PENDING',
              createdAt: '2026-12-10T10:00:00.000Z',
            },
            uploadUrl: 'https://files.example.test/bucket/key?X-Amz-Signature=abc',
            uploadHeaders: { 'Content-Type': 'text/plain' },
            expiresAt: '2026-12-10T10:05:00.000Z',
          },
          { status: 201 },
        );
      }),
      http.put('https://files.example.test/bucket/key', ({ request }) => {
        put(request.headers.get('content-type'));
        return s3Response(200);
      }),
      http.post(`*/api/files/${fileId}/complete`, () =>
        HttpResponse.json({
          id: fileId,
          channelId: CHANNEL_A,
          uploaderId: '00000000-0000-7000-8000-000000000002',
          name: 'notes.txt',
          size: 2048,
          mime: 'text/plain',
          status: 'READY',
          createdAt: '2026-12-10T10:00:00.000Z',
        }),
      ),
    );
    renderWithApi(view(CHANNEL_A));

    const file = new File(['x'.repeat(2048)], 'notes.txt', { type: 'text/plain' });
    await user.upload(screen.getByTestId('composer-file-input'), file);

    const list = await screen.findByRole('list', { name: 'Attached files' });
    expect(list).toHaveTextContent('notes.txt');
    expect(list).toHaveTextContent('2 kB');
    expect(await screen.findByText('Uploaded')).toBeInTheDocument();
    expect(put).toHaveBeenCalledWith('text/plain');
  });

  it('refuses a file over 25 MB before asking the api', async () => {
    const user = userEvent.setup();
    const asked = vi.fn();
    server.use(
      http.post('*/api/files/upload-url', () => {
        asked();
        return new HttpResponse(null, { status: 500 });
      }),
    );
    renderWithApi(view(CHANNEL_A));

    const file = new File(['x'], 'huge.bin', { type: 'application/octet-stream' });
    Object.defineProperty(file, 'size', { value: 25 * 1024 * 1024 + 1 });
    await user.upload(screen.getByTestId('composer-file-input'), file);

    expect(await screen.findByRole('alert')).toHaveTextContent('The file is larger than 25 MB.');
    expect(asked).not.toHaveBeenCalled();
  });

  it('disables attaching in an archived channel', () => {
    renderWithApi(view(CHANNEL_A, true));
    expect(screen.getByRole('button', { name: 'Attach a file' })).toBeDisabled();
  });

  it('sends a ready file with no text and clears the list (UL-263)', async () => {
    const user = userEvent.setup();
    const fileId = '00000000-0000-7000-8000-00000000000e';
    const sent = vi.fn();
    const file = {
      id: fileId,
      channelId: CHANNEL_A,
      uploaderId: '00000000-0000-7000-8000-000000000002',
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
            uploadUrl: 'https://files.example.test/bucket/key2',
            uploadHeaders: { 'Content-Type': 'text/plain' },
            expiresAt: '2026-12-10T10:05:00.000Z',
          },
          { status: 201 },
        ),
      ),
      http.put('https://files.example.test/bucket/key2', () => s3Response(200)),
      http.post(`*/api/files/${fileId}/complete`, () => HttpResponse.json(file)),
      http.post(`*/api/channels/${CHANNEL_A}/messages`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        sent(body);
        return HttpResponse.json(
          {
            id: '00000000-0000-7000-8000-000000000099',
            seq: '1',
            channelId: CHANNEL_A,
            authorId: '00000000-0000-7000-8000-000000000002',
            clientMsgId: body.clientMsgId,
            body: '',
            createdAt: '2026-12-10T10:00:01.000Z',
            version: 1,
            editedAt: null,
            deletedAt: null,
            deletedByModerator: false,
            attachments: [
              {
                fileId,
                name: 'notes.txt',
                mime: 'text/plain',
                size: 5,
                status: 'READY',
                width: null,
                height: null,
              },
            ],
          },
          { status: 201 },
        );
      }),
    );
    renderWithApi(view(CHANNEL_A));

    const send = screen.getByRole('button', { name: 'Send' });
    expect(send).toBeDisabled();
    await user.upload(
      screen.getByTestId('composer-file-input'),
      new File(['hello'], 'notes.txt', { type: 'text/plain' }),
    );
    await screen.findByText('Uploaded');
    expect(send).toBeEnabled();

    await user.click(send);
    await waitFor(() => {
      expect(sent).toHaveBeenCalledWith(
        expect.objectContaining({ body: '', attachmentIds: [fileId] }),
      );
    });
    expect(screen.queryByRole('list', { name: 'Attached files' })).not.toBeInTheDocument();
  });
});

describe('MessageComposer upload errors (UL-272)', () => {
  const FILE_ID = '00000000-0000-7000-8000-00000000000f';
  const stored = {
    id: FILE_ID,
    channelId: CHANNEL_A,
    uploaderId: '00000000-0000-7000-8000-000000000002',
    name: 'notes.txt',
    size: 5,
    mime: 'text/plain',
    status: 'READY',
    createdAt: '2026-12-10T10:00:00.000Z',
  };
  const issued = () =>
    HttpResponse.json(
      {
        file: { ...stored, status: 'PENDING' },
        uploadUrl: 'https://files.example.test/bucket/key?X-Amz-Signature=abc',
        uploadHeaders: { 'Content-Type': 'text/plain' },
        expiresAt: '2026-12-10T10:05:00.000Z',
      },
      { status: 201 },
    );
  const notes = () => new File(['hello'], 'notes.txt', { type: 'text/plain' });

  async function pick(file: File) {
    const user = userEvent.setup();
    renderWithApi(view(CHANNEL_A));
    await user.upload(screen.getByTestId('composer-file-input'), file);
    return user;
  }

  it('too large: says so in an alert and offers only Remove', async () => {
    const file = new File(['x'], 'huge.txt', { type: 'text/plain' });
    Object.defineProperty(file, 'size', { value: 25 * 1024 * 1024 + 1 });
    await pick(file);

    expect(await screen.findByRole('alert')).toHaveTextContent('The file is larger than 25 MB.');
    expect(screen.queryByRole('button', { name: 'Retry uploading huge.txt' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Remove huge.txt' })).toBeInTheDocument();
    // On a phone the row may be scrolled away, the line under the list is not (UL-855).
    expect(screen.getByTestId('failed-files')).toHaveTextContent('Not uploaded (1 of 1): huge.txt');
  });

  it('a type the api refuses (415): says so and offers only Remove', async () => {
    server.use(
      http.post('*/api/files/upload-url', () =>
        HttpResponse.json(
          { statusCode: 415, code: 'file.type_not_allowed', message: 'File type not allowed' },
          { status: 415 },
        ),
      ),
    );
    await pick(notes());

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Files of this type cannot be uploaded.',
    );
    expect(screen.queryByRole('button', { name: 'Retry uploading notes.txt' })).toBeNull();
  });

  it('no network: says so and Retry uploads the file again', async () => {
    let attempts = 0;
    server.use(
      http.post('*/api/files/upload-url', () => {
        attempts += 1;
        return attempts === 1 ? HttpResponse.error() : issued();
      }),
      http.put('https://files.example.test/bucket/key', () => s3Response(200)),
      http.post(`*/api/files/${FILE_ID}/complete`, () => HttpResponse.json(stored)),
    );
    const user = await pick(notes());

    expect(await screen.findByRole('alert')).toHaveTextContent('No connection.');
    await user.click(screen.getByRole('button', { name: 'Retry uploading notes.txt' }));

    expect(await screen.findByText('Uploaded')).toBeInTheDocument();
    expect(attempts).toBe(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('an expired link (S3 403 with an XML body): says so, and Retry asks for a new link', async () => {
    let links = 0;
    let puts = 0;
    server.use(
      http.post('*/api/files/upload-url', () => {
        links += 1;
        return issued();
      }),
      http.put('https://files.example.test/bucket/key', () => {
        puts += 1;
        return puts === 1
          ? s3Response(
              403,
              '<?xml version="1.0"?><Error><Code>AccessDenied</Code><Message>Request has expired</Message></Error>',
              { 'Content-Type': 'application/xml' },
            )
          : s3Response(200);
      }),
      http.post(`*/api/files/${FILE_ID}/complete`, () => HttpResponse.json(stored)),
    );
    const user = await pick(notes());

    expect(await screen.findByRole('alert')).toHaveTextContent('The upload link has expired.');
    await user.click(screen.getByRole('button', { name: 'Retry uploading notes.txt' }));

    expect(await screen.findByText('Uploaded')).toBeInTheDocument();
    expect(links).toBe(2);
  });

  it('RATE_LIMITED: names the wait and enables Retry once it is over', async () => {
    server.use(
      http.post('*/api/files/upload-url', () =>
        HttpResponse.json(
          { statusCode: 429, code: 'request.too_many', message: 'Too many', retryAfterMs: 2000 },
          { status: 429 },
        ),
      ),
    );
    await pick(notes());

    expect(await screen.findByRole('alert')).toHaveTextContent('Retry in 2 s:');
    const retry = screen.getByRole('button', { name: 'Retry uploading notes.txt' });
    expect(retry).toBeDisabled();

    await waitFor(
      () => {
        expect(retry).toBeEnabled();
      },
      { timeout: 4000 },
    );
    expect(screen.getByRole('alert')).toHaveTextContent('You can retry now.');
  });
});

describe('MessageComposer and files that did not upload (UL-867)', () => {
  const WAITS = 'To send, retry or remove the files that did not upload: 1';
  const text = (name: string) => new File(['hello'], name, { type: 'text/plain' });
  let broken: Set<string>;
  let links: string[];
  let sent: { body: string; attachmentIds?: string[] }[];

  /** The id of a file ends in the number of its name: `f3.txt` is `…0003`. */
  const idOf = (name: string) =>
    `00000000-0000-7000-8000-${(/\d+/.exec(name)?.[0] ?? '0').padStart(12, '0')}`;
  const stored = (id: string, status: string) => ({
    id,
    channelId: CHANNEL_A,
    uploaderId: '00000000-0000-7000-8000-000000000002',
    name: `f${String(Number(id.slice(-12)))}.txt`,
    size: 5,
    mime: 'text/plain',
    status,
    createdAt: '2026-12-10T10:00:00.000Z',
  });

  beforeEach(() => {
    resetComposerDrafts();
    broken = new Set();
    links = [];
    sent = [];
    server.use(
      http.post('*/api/files/upload-url', async ({ request }) => {
        const { name } = (await request.json()) as { name: string };
        links.push(name);
        if (broken.has(name)) return HttpResponse.error();
        return HttpResponse.json(
          {
            file: stored(idOf(name), 'PENDING'),
            uploadUrl: 'https://files.example.test/bucket/key',
            uploadHeaders: { 'Content-Type': 'text/plain' },
            expiresAt: '2026-12-10T10:05:00.000Z',
          },
          { status: 201 },
        );
      }),
      http.put('https://files.example.test/bucket/key', () => s3Response(200)),
      http.post('*/api/files/:id/complete', ({ params }) =>
        HttpResponse.json(stored(String(params.id), 'READY')),
      ),
      http.post(`*/api/channels/${CHANNEL_A}/messages`, async ({ request }) => {
        sent.push((await request.json()) as (typeof sent)[number]);
        return new HttpResponse(null, { status: 500 });
      }),
    );
  });

  const rows = () => screen.queryAllByRole('listitem');
  const send = () => screen.getByRole('button', { name: 'Send' });
  const pick = (user: ReturnType<typeof userEvent.setup>, names: string[]) =>
    user.upload(screen.getByTestId('composer-file-input'), names.map(text));

  async function oneReadyOneFailed() {
    const user = userEvent.setup();
    broken.add('f2.txt');
    renderWithApi(view(CHANNEL_A));
    await pick(user, ['f1.txt', 'f2.txt']);
    await screen.findByText('Uploaded');
    await screen.findByRole('alert');
    await user.type(screen.getByLabelText('Message'), 'see the files');
    return user;
  }

  it('sends nothing by Enter, Ctrl+Enter or the form, says why, and keeps text and files', async () => {
    const user = await oneReadyOneFailed();
    expect(send()).toBeDisabled();
    expect(send()).toHaveAccessibleDescription(WAITS);
    expect(screen.getByLabelText('Message')).toHaveAccessibleDescription(WAITS);
    // The row may be scrolled out of the list: the file is named next to Send.
    expect(screen.getByTestId('send-waits')).toHaveTextContent('Not uploaded (1 of 2): f2.txt');

    await user.keyboard('{Enter}{Control>}{Enter}{/Control}');
    fireEvent.submit(screen.getByRole('form', { name: 'Send a message' }));
    expect(rows()).toHaveLength(2);
    expect(screen.getByLabelText('Message')).toHaveValue('see the files');
    expect(sent).toEqual([]);
  });

  it('sends the rest once the failed file is removed', async () => {
    const user = await oneReadyOneFailed();
    await user.click(screen.getByRole('button', { name: 'Remove f2.txt' }));
    expect(send()).not.toHaveAccessibleDescription();
    await user.click(send());
    await waitFor(() => {
      expect(sent).toMatchObject([{ body: 'see the files', attachmentIds: [idOf('f1')] }]);
    });
  });

  it('sends both files once the retry succeeded', async () => {
    const user = await oneReadyOneFailed();
    broken.clear();
    await user.click(screen.getByRole('button', { name: 'Retry uploading f2.txt' }));
    await waitFor(() => {
      expect(send()).toBeEnabled();
    });
    await user.click(send());
    await waitFor(() => {
      expect(sent).toMatchObject([{ attachmentIds: [idOf('f1'), idOf('f2')] }]);
    });
  });

  it('waits for a file no retry can help, until it is removed', async () => {
    const user = userEvent.setup();
    renderWithApi(view(CHANNEL_A));
    await user.type(screen.getByLabelText('Message'), 'hi');
    const huge = text('huge.txt');
    Object.defineProperty(huge, 'size', { value: 25 * 1024 * 1024 + 1 });
    await user.upload(screen.getByTestId('composer-file-input'), huge);
    await screen.findByRole('alert');
    expect(send()).toBeDisabled();
    expect(send()).toHaveAccessibleDescription(WAITS);
    await user.click(screen.getByRole('button', { name: 'Remove huge.txt' }));
    expect(send()).toBeEnabled();
  });

  it('takes ten files and says how many were left out', async () => {
    const user = userEvent.setup();
    const addFilesRef: { current: ((files: Iterable<File>) => void) | null } = { current: null };
    renderWithApi(
      <MessageComposer
        channelId={CHANNEL_A}
        channelName="general"
        isArchived={false}
        addFilesRef={addFilesRef}
      />,
    );
    const names = Array.from({ length: 12 }, (_, index) => `f${String(index + 1)}.txt`);
    const notice = (count: number) =>
      screen.queryByText(`A message holds up to 10 files. Not added: ${String(count)}.`);
    await pick(user, names);
    expect(rows()).toHaveLength(10);
    expect(notice(2)).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getAllByText('Uploaded')).toHaveLength(10);
    });
    expect(links).toHaveLength(10);

    // Dropped files go through the same limit.
    act(() => {
      addFilesRef.current?.(names.slice(0, 3).map(text));
    });
    expect(rows()).toHaveLength(10);
    expect(notice(3)).toBeInTheDocument();

    // The same count again is a new text in the same live region: it is read out again.
    const said = notice(3)!;
    const region = said.closest('[role="status"]');
    act(() => {
      addFilesRef.current?.(names.slice(0, 3).map(text));
    });
    expect(notice(3)).not.toBe(said);
    expect(notice(3)!.closest('[role="status"]')).toBe(region);

    await user.click(screen.getByRole('button', { name: 'Remove f1.txt' }));
    expect(region).toBeInTheDocument();
    expect(region).toBeEmptyDOMElement();
    expect(notice(3)).not.toBeInTheDocument();
    await pick(user, ['f11.txt']);
    expect(rows()).toHaveLength(10);
    expect(screen.queryByText(/Not added/)).not.toBeInTheDocument();
  });

  it('does not bring the notice back over the empty list of a channel opened again', async () => {
    const user = userEvent.setup();
    const { rerender } = renderWithApi(view(CHANNEL_A));
    await pick(
      user,
      Array.from({ length: 12 }, (_, index) => `f${String(index + 1)}.txt`),
    );
    expect(screen.getByText(/Not added: 2/)).toBeInTheDocument();
    rerender(view(CHANNEL_B));
    rerender(view(CHANNEL_A));
    expect(rows()).toHaveLength(0);
    expect(screen.queryByText(/Not added/)).not.toBeInTheDocument();
  });

  // CSS shows one of the two: under the files on a narrow screen, beside the reason on a wide one.
  it.each([
    ['under the files', 0],
    ['in the footer', 1],
  ])('retries every failed file with one press, %s', async (_place, index) => {
    const user = userEvent.setup();
    renderWithApi(view(CHANNEL_A));
    ['f1.txt', 'f2.txt', 'f3.txt'].forEach((name) => broken.add(name));
    await pick(user, ['f1.txt', 'f2.txt', 'f3.txt']);
    await waitFor(() => {
      expect(screen.getAllByRole('alert')).toHaveLength(3);
    });
    broken.clear();
    links.length = 0;
    const buttons = screen.getAllByRole('button', { name: 'Retry all' });
    expect(buttons).toHaveLength(2);
    await user.click(buttons[index]!);
    await waitFor(() => {
      expect(screen.getAllByText('Uploaded')).toHaveLength(3);
    });
    expect(links.sort()).toEqual(['f1.txt', 'f2.txt', 'f3.txt']);
    expect(send()).toBeEnabled();
  });
});
