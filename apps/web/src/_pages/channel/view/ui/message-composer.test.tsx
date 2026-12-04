import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { MESSAGE_BODY_MAX_LENGTH } from '@app/contracts';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { resetComposerDrafts } from '../model/composer-drafts';
import { MessageComposer } from './message-composer';

const CHANNEL_A = '00000000-0000-7000-8000-000000000001';
const CHANNEL_B = '00000000-0000-7000-8000-000000000002';

function view(channelId: string, isArchived = false, onSent?: () => void, channelName = 'general') {
  return (
    <MessageComposer
      channelId={channelId}
      channelName={channelName}
      isArchived={isArchived}
      onSent={onSent}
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
    const onSent = vi.fn();
    renderWithApi(view(CHANNEL_A, false, onSent));

    const textarea = screen.getByLabelText('Message');
    await user.type(textarea, 'Hello');
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(posts).toHaveLength(1);
      expect(posts[0]).toBe('Hello');
      expect(textarea).toHaveValue('');
      expect(onSent).toHaveBeenCalledTimes(1);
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

  it('keeps a new draft when an earlier send finishes after the composer was reopened', async () => {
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
    // Leave the channel while the send is in flight, come back and start another message.
    await user.click(screen.getByRole('button', { name: 'Toggle' }));
    await user.click(screen.getByRole('button', { name: 'Toggle' }));
    const reopened = screen.getByLabelText('Message');
    expect(reopened).toHaveValue('first');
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

  it('retries a failed send with the same clientMsgId, then uses a new one after the text changes', async () => {
    const keys: string[] = [];
    server.use(
      http.post(`*/api/channels/${CHANNEL_A}/messages`, async ({ request }) => {
        const body = (await request.json()) as { clientMsgId: string; body: string };
        keys.push(body.clientMsgId);
        if (keys.length === 1) return HttpResponse.error();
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
    renderWithApi(view(CHANNEL_A));

    const textarea = screen.getByLabelText('Message');
    fireEvent.change(textarea, { target: { value: 'Once' } });
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(screen.getByText(/Couldn't send/)).toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: 'Send' }));
    // The retry succeeds: the draft is cleared, so Send is disabled until new text is typed.
    await waitFor(() => {
      expect(keys).toHaveLength(2);
      expect(textarea).toHaveValue('');
    });
    expect(keys[1]).toBe(keys[0]);
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();

    fireEvent.change(textarea, { target: { value: 'Once more' } });
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(keys).toHaveLength(3);
    });
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('keeps the draft when sending fails', async () => {
    server.use(
      http.post(`*/api/channels/${CHANNEL_A}/messages`, () =>
        HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(view(CHANNEL_A));

    const textarea = screen.getByLabelText('Message');
    fireEvent.change(textarea, { target: { value: 'Did not send' } });
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(await screen.findByText(/Couldn't send/)).toBeInTheDocument();
    expect(textarea).toHaveValue('Did not send');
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

  it('resets the API error when formatting is applied', async () => {
    server.use(
      http.post(`*/api/channels/${CHANNEL_A}/messages`, () =>
        HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(view(CHANNEL_A));

    const textarea = screen.getByLabelText<HTMLTextAreaElement>('Message');
    fireEvent.change(textarea, { target: { value: 'fail' } });
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText(/Couldn't send/)).toBeInTheDocument();

    textarea.setSelectionRange(0, 4);
    await user.click(screen.getByRole('button', { name: 'Bold' }));

    expect(screen.queryByText(/Couldn't send/)).not.toBeInTheDocument();
  });
});
