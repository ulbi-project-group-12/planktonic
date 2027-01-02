import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { HttpResponse, http } from 'msw';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi, renderWithIntl } from '@/shared/lib/testing';
import { MessageRow, type MessageRowAction } from './message-row';

const message = {
  id: '019a8f00-0000-7000-8000-000000000301',
  seq: '42',
  body: 'A **markdown** message',
  createdAt: '2026-11-30T10:02:00.000Z',
};

function row(props: Partial<Parameters<typeof MessageRow>[0]> = {}) {
  return <MessageRow message={message} authorName="Мария Соколова" {...props} />;
}

describe('MessageRow', () => {
  it('renders author, time and Markdown text with stable message handles', () => {
    const { container } = renderWithIntl(row());

    expect(screen.getByText('Мария Соколова')).toBeInTheDocument();
    expect(container.querySelector('time')).toHaveAttribute('dateTime', message.createdAt);
    expect(screen.getByText('markdown').tagName).toBe('STRONG');
    expect(container.querySelector('[data-message-id]')).toHaveAttribute(
      'data-message-seq',
      message.seq,
    );
  });

  it('does not expose data-message-seq when the message has no seq', () => {
    const { container } = renderWithIntl(
      row({ message: { id: message.id, body: message.body, createdAt: message.createdAt } }),
    );

    const article = container.querySelector('[data-message-id]');
    expect(article).not.toHaveAttribute('data-message-seq');
  });

  it('renders slots for time marks and blocks below the text', () => {
    renderWithIntl(
      row({
        timeAccessories: <span>Edited</span>,
        children: <div>Reactions and attachments</div>,
      }),
    );

    expect(screen.getByText('Edited')).toBeInTheDocument();
    expect(screen.getByText('Reactions and attachments')).toBeInTheDocument();
  });

  it('builds the menu from data and applies own-message and permission conditions', async () => {
    const onEdit = vi.fn();
    const onPin = vi.fn();
    const onDelete = vi.fn();
    const actions: MessageRowAction[] = [
      {
        id: 'edit',
        label: 'Edit',
        visible: ({ isOwnMessage }) => isOwnMessage,
        onSelect: onEdit,
      },
      {
        id: 'pin',
        label: 'Pin',
        visible: ({ permissions }) => permissions.canPin === true,
        onSelect: onPin,
      },
      { id: 'delete', label: 'Delete', visible: false, onSelect: onDelete },
    ];
    const user = userEvent.setup();
    renderWithIntl(row({ isOwnMessage: true, permissions: { canPin: true }, actions }));

    await user.click(screen.getByRole('button', { name: 'Message actions' }));
    expect(screen.getByRole('menuitem', { name: 'Edit' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Pin' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Delete' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
    expect(onEdit).toHaveBeenCalledWith(
      expect.objectContaining({
        message,
        isOwnMessage: true,
        permissions: { canPin: true },
      }),
    );
    expect(onPin).not.toHaveBeenCalled();
  });

  it('hides actions that do not match the message context', () => {
    const actions: MessageRowAction[] = [
      {
        id: 'edit',
        label: 'Edit',
        visible: ({ isOwnMessage }) => isOwnMessage,
        onSelect: vi.fn(),
      },
      {
        id: 'pin',
        label: 'Pin',
        visible: ({ permissions }) => permissions.canPin === true,
        onSelect: vi.fn(),
      },
    ];
    renderWithIntl(row({ isOwnMessage: false, permissions: { canPin: false }, actions }));

    expect(screen.queryByRole('button', { name: 'Message actions' })).not.toBeInTheDocument();
  });

  it('adds a new action as one data entry without row-specific branching', async () => {
    const baseActions: MessageRowAction[] = [
      { id: 'reply', label: 'Reply in thread', onSelect: vi.fn() },
    ];
    const user = userEvent.setup();
    renderWithIntl(
      row({
        actions: [...baseActions, { id: 'copy-link', label: 'Copy link', onSelect: vi.fn() }],
      }),
    );

    await user.click(screen.getByRole('button', { name: 'Message actions' }));
    expect(screen.getByRole('menuitem', { name: 'Reply in thread' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Copy link' })).toBeInTheDocument();
  });

  it('keeps plain-text line breaks inside a paragraph', () => {
    const { container } = renderWithIntl(
      row({ message: { ...message, body: 'first line\nsecond line' } }),
    );

    const paragraph = container.querySelector('[data-slot="markdown"] p');
    expect(paragraph?.innerHTML).toBe('first line<br>\nsecond line');
  });

  it('keeps line breaks inside a list item without blank lines between blocks', () => {
    const { container } = renderWithIntl(
      row({ message: { ...message, body: '- first\n  second\n- third\n\nafter' } }),
    );

    const items = container.querySelectorAll('[data-slot="markdown"] li');
    expect(items).toHaveLength(2);
    expect(items[0]?.querySelector('br')).not.toBeNull();
    expect(items[0]?.textContent).toBe('first\nsecond');
    // No pre-wrap anywhere: the newlines react-markdown puts between blocks stay collapsed.
    expect(container.querySelector('[data-slot="markdown"]')?.className).not.toMatch(/pre-wrap/);
  });

  it('opens and runs an action from the keyboard and returns focus to the trigger', async () => {
    const onReply = vi.fn();
    const user = userEvent.setup();
    renderWithIntl(
      row({
        actions: [
          { id: 'reply', label: 'Reply in thread', onSelect: onReply },
          { id: 'copy-link', label: 'Copy link', onSelect: vi.fn() },
        ],
      }),
    );

    await user.tab();
    const trigger = screen.getByRole('button', { name: 'Message actions' });
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu');

    await user.keyboard('{Enter}');
    expect(screen.getByRole('menu')).toBeInTheDocument();
    expect(trigger).toHaveAttribute('data-state', 'open');
    await waitFor(() => {
      expect(screen.getByRole('menuitem', { name: 'Reply in thread' })).toHaveFocus();
    });

    await user.keyboard('{Enter}');
    expect(onReply).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(trigger).toHaveFocus();
    });
  });

  it('keeps the row usable with an empty menu', () => {
    renderWithIntl(row({ actions: [] }));

    expect(screen.getByText('Мария Соколова')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Message actions' })).not.toBeInTheDocument();
  });

  it.each([
    [false, 'Message deleted'],
    [true, 'Message deleted by admin'],
  ])('labels a tombstone deleted by a moderator (%s) as "%s" (UL-478)', (byModerator, label) => {
    const actions: MessageRowAction[] = [{ id: 'delete', label: 'Delete', onSelect: vi.fn() }];
    renderWithIntl(
      row({
        message: {
          ...message,
          body: '',
          deletedAt: '2026-11-30T10:05:00.000Z',
          deletedByModerator: byModerator,
        },
        actions,
      }),
    );

    expect(screen.getByText(label, { exact: true })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Message actions' })).not.toBeInTheDocument();
  });
});

describe('MessageRow task plaques (UL-284)', () => {
  const tasks = [
    { key: 'WEB-7', projectKey: 'WEB', title: 'Fix the login page', status: 'TODO' as const },
    { key: 'OPS-3', projectKey: 'OPS', title: 'Rotate the certificates', status: 'DONE' as const },
  ];

  it('renders a linked plaque per task with key, title and status', () => {
    renderWithIntl(row({ message: { ...message, tasks }, workspaceSlug: 'dev' }));

    const first = screen.getByRole('link', { name: /WEB-7/ });
    expect(first).toHaveAttribute('href', '/workspaces/dev/projects/WEB/tasks/WEB-7');
    expect(first).toHaveTextContent('Fix the login page');
    expect(first).toHaveTextContent('To do');
    const second = screen.getByRole('link', { name: /OPS-3/ });
    expect(second).toHaveAttribute('href', '/workspaces/dev/projects/OPS/tasks/OPS-3');
    expect(second).toHaveTextContent('Done');
  });

  it('keeps the plaques on a tombstone', () => {
    renderWithIntl(
      row({
        message: { ...message, body: '', deletedAt: '2026-11-30T10:05:00.000Z', tasks },
        workspaceSlug: 'dev',
      }),
    );

    expect(screen.getByRole('link', { name: /WEB-7/ })).toBeInTheDocument();
  });

  it('renders no plaque without tasks or without the workspace slug', () => {
    const { rerender } = renderWithIntl(row({ workspaceSlug: 'dev' }));
    expect(screen.queryByRole('link')).not.toBeInTheDocument();

    rerender(row({ message: { ...message, tasks } }));
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('shows each attachment with its name and size, and none on a deleted message', () => {
    const attachments = [
      {
        fileId: '019a8f00-0000-7000-8000-000000000401',
        name: 'report.pdf',
        mime: 'application/pdf',
        size: 1572864,
        status: 'READY' as const,
        width: null,
        height: null,
      },
    ];
    const first = renderWithIntl(row({ message: { ...message, attachments } }));

    const list = screen.getByRole('list', { name: 'Files' });
    expect(list).toHaveTextContent('report.pdf');
    expect(list).toHaveTextContent('1.5 MB');

    first.unmount();
    renderWithIntl(
      row({
        message: { ...message, attachments, deletedAt: '2026-11-30T10:03:00.000Z' },
      }),
    );
    expect(screen.queryByRole('list', { name: 'Files' })).not.toBeInTheDocument();
  });

  describe('thread line (UL-244)', () => {
    const REPLIER = '019a8f00-0000-7000-8000-000000000401';
    const thread = {
      replyCount: 3,
      lastReplyAt: '2026-11-30T10:05:00.000Z',
      recentReplierIds: [REPLIER],
    };

    it('shows the count, the last reply time and opens the thread of its message', async () => {
      const onOpenThread = vi.fn();
      const { container } = renderWithIntl(
        row({
          message: { ...message, thread },
          onOpenThread,
          authorNames: new Map([[REPLIER, 'Иван Петров']]),
        }),
      );

      expect(screen.getByText('3 replies')).toBeInTheDocument();
      expect(container.querySelectorAll('time')[1]).toHaveAttribute('dateTime', thread.lastReplyAt);
      await userEvent.click(screen.getByRole('button', { name: /3 replies.*Open thread/ }));
      expect(onOpenThread).toHaveBeenCalledExactlyOnceWith(message.id);
    });

    it('has no line without replies or without a way to open the thread', () => {
      const { rerender } = renderWithIntl(row({ onOpenThread: vi.fn() }));
      expect(screen.queryByText(/repl/)).not.toBeInTheDocument();

      rerender(row({ message: { ...message, thread } }));
      expect(screen.queryByText('3 replies')).not.toBeInTheDocument();
    });

    it('shows one avatar per replier even when their names repeat', () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const OTHER = '019a8f00-0000-7000-8000-000000000402';
      const { container } = renderWithIntl(
        row({
          message: { ...message, thread: { ...thread, recentReplierIds: [REPLIER, OTHER] } },
          onOpenThread: vi.fn(),
        }),
      );

      const avatars = container.querySelectorAll('[data-slot="avatar-group"] > div > *');
      expect(avatars).toHaveLength(2);
      expect(error).not.toHaveBeenCalledWith(
        expect.stringContaining('same key'),
        expect.anything(),
        expect.anything(),
      );
      error.mockRestore();
    });

    it('keeps the line under a deleted root, so its thread stays reachable', () => {
      renderWithIntl(
        row({
          message: { ...message, thread, deletedAt: '2026-11-30T10:06:00.000Z' },
          onOpenThread: vi.fn(),
        }),
      );

      expect(screen.getByText('3 replies')).toBeInTheDocument();
    });
  });

  it('links task keys of the channel project to the task card (UL-290)', () => {
    // The mention reads its status through the query cache (UL-291), so the row needs a client;
    // the task exists, so the link stays once the status arrives too.
    server.use(
      http.get('*/api/workspaces/acme/projects/WEB/tasks/mentions', () =>
        HttpResponse.json([{ key: 'WEB-12', title: 'Took', status: 'TODO' }]),
      ),
    );
    renderWithApi(
      row({
        message: { ...message, body: 'Took WEB-12, API-3 is theirs' },
        workspaceSlug: 'acme',
        projectKey: 'WEB',
      }),
    );

    expect(screen.getByRole('link', { name: 'WEB-12' })).toHaveAttribute(
      'href',
      '/workspaces/acme/projects/WEB/tasks/WEB-12',
    );
    expect(screen.queryByRole('link', { name: 'API-3' })).not.toBeInTheDocument();
  });

  it('keeps task keys as text in a DM or without the workspace slug', () => {
    const body = { ...message, body: 'Took WEB-12' };
    const { rerender } = renderWithIntl(row({ message: body, workspaceSlug: 'acme' }));
    expect(screen.queryByRole('link')).not.toBeInTheDocument();

    rerender(row({ message: body, projectKey: 'WEB' }));
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  describe('reaction chips (UL-246)', () => {
    const reactions = [
      { emoji: '👍', count: 2, mine: true },
      { emoji: '🎉', count: 1, mine: false },
    ];

    it('shows each chip with its count and marks the reader’s own as pressed', () => {
      renderWithIntl(row({ message: { ...message, reactions } }));

      const mine = screen.getByRole('button', { name: /👍 2 reactions, including yours/ });
      const others = screen.getByRole('button', { name: /🎉 1 reaction\. React too/ });
      expect(mine).toHaveAttribute('aria-pressed', 'true');
      expect(mine).toHaveTextContent('👍2');
      expect(others).toHaveAttribute('aria-pressed', 'false');
    });

    it('toggles by the message id: a click on the own chip takes it back, on another puts it', async () => {
      const onToggleReaction = vi.fn();
      const onAddReaction = vi.fn();
      renderWithIntl(row({ message: { ...message, reactions }, onToggleReaction, onAddReaction }));

      await userEvent.click(screen.getByRole('button', { name: /👍/ }));
      await userEvent.click(screen.getByRole('button', { name: /🎉/ }));
      await userEvent.click(screen.getByRole('button', { name: 'Add reaction' }));

      expect(onToggleReaction.mock.calls).toEqual([
        [message.id, '👍', false],
        [message.id, '🎉', true],
      ]);
      expect(onAddReaction).toHaveBeenCalledWith(message.id);
    });

    it('keeps the chips read-only without a toggle handler and hides them on a tombstone', () => {
      const { rerender } = renderWithIntl(row({ message: { ...message, reactions } }));
      expect(screen.getByRole('button', { name: /👍/ })).toBeDisabled();
      expect(screen.queryByRole('button', { name: 'Add reaction' })).not.toBeInTheDocument();

      rerender(row({ message: { ...message, reactions, deletedAt: '2026-11-30T11:00:00.000Z' } }));
      expect(screen.queryByRole('group', { name: 'Reactions' })).not.toBeInTheDocument();
    });
  });

  describe('forwarded copy (UL-200)', () => {
    const forwarded = {
      messageId: '019a8f00-0000-7000-8000-000000000399',
      channelId: '019a8f00-0000-7000-8000-000000000398',
      body: 'The **original** text',
      createdAt: '2026-11-29T08:00:00.000Z',
    };

    it('shows the note, the snapshot and a link to the original', () => {
      renderWithIntl(
        row({ message: { ...message, body: 'FYI', forwarded }, workspaceSlug: 'team' }),
      );
      expect(screen.getByText('FYI')).toBeInTheDocument();
      expect(screen.getByText('Forwarded')).toBeInTheDocument();
      expect(screen.getByText('original').tagName).toBe('STRONG');
      expect(screen.getByRole('link', { name: 'Open original' })).toHaveAttribute(
        'href',
        `/workspaces/team/channels/${forwarded.channelId}?message=${forwarded.messageId}`,
      );
    });

    it('shows only the card when there is no note, and no link without a workspace', () => {
      const { container } = renderWithIntl(row({ message: { ...message, body: '', forwarded } }));
      expect(container.querySelectorAll('[data-testid="forwarded-message"]')).toHaveLength(1);
      expect(screen.queryByRole('link')).not.toBeInTheDocument();
    });
  });
});

describe('MessageRow with a pull request (UL-332)', () => {
  const pullRequest = {
    number: 12,
    title: 'Add the launch checklist',
    url: 'https://github.com/acme/web/pull/12',
    authorLogin: 'octocat',
    state: 'OPEN' as const,
    ciState: null,
    reviewState: null,
    reviewRequested: 0,
  };
  const github = { ...message, pullRequest };

  it('shows the card instead of the body, signed by GitHub', () => {
    renderWithApi(row({ message: github }));

    expect(screen.getByRole('link', { name: pullRequest.title })).toBeInTheDocument();
    expect(screen.queryByText('markdown')).not.toBeInTheDocument();
    expect(screen.getByText('GitHub')).toBeInTheDocument();
    expect(screen.queryByText('Мария Соколова')).not.toBeInTheDocument();
  });

  it('shows the GitHub mark in place of an avatar', () => {
    const { container } = renderWithApi(row({ message: github }));

    expect(container.querySelector('article > [data-slot="avatar"]')).not.toBeInTheDocument();
    expect(container.querySelector('article > span:first-child svg')).toBeInTheDocument();
  });

  it('signs one known by its mark alone as GitHub, without a card (UL-1137)', () => {
    const marked = { ...message, isPullRequest: true, deletedAt: message.createdAt };
    const { container } = renderWithApi(row({ message: marked }));

    expect(screen.getByText('GitHub')).toBeInTheDocument();
    expect(screen.queryByText('Мария Соколова')).not.toBeInTheDocument();
    expect(container.querySelector('article > [data-slot="avatar"]')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pull-request-card')).not.toBeInTheDocument();
  });

  it('shows no card for a deleted message', () => {
    renderWithApi(row({ message: { ...github, deletedAt: message.createdAt } }));

    expect(screen.getByText('Message deleted')).toBeInTheDocument();
    expect(screen.queryByTestId('pull-request-card')).not.toBeInTheDocument();
  });
});
