import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { resetComposerDrafts } from '../model/composer-drafts';
import { MessageComposer, type MentionSource } from './message-composer';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const OTHER_CHANNEL = '00000000-0000-7000-8000-000000000002';
const ME = '019a8f00-0000-7000-8000-000000000004';
const IVAN = '019a8f00-0000-7000-8000-00000000000a';
const IRINA = '019a8f00-0000-7000-8000-00000000000b';
const BORIS = '019a8f00-0000-7000-8000-00000000000c';

const people: MentionSource = {
  kind: 'people',
  people: [
    { userId: IVAN, name: 'Иван Петров' },
    { userId: IRINA, name: 'Ирина' },
    { userId: BORIS, name: 'Boris' },
  ],
  offerHere: true,
};

function capturePosts(): string[] {
  const posts: string[] = [];
  server.use(
    http.get('*/api/auth/me', () =>
      HttpResponse.json({
        id: ME,
        name: 'Me',
        email: 'me@example.com',
        tz: 'UTC',
        locale: null,
        emailVerified: true,
      }),
    ),
    http.post('*/api/channels/:channelId/messages', async ({ request }) => {
      const { body } = (await request.json()) as { body: string };
      posts.push(body);
      return HttpResponse.json({}, { status: 201 });
    }),
  );
  return posts;
}

function renderComposer(source: MentionSource = people, channelId = CHANNEL) {
  return renderWithApi(
    <MessageComposer
      channelId={channelId}
      channelName="general"
      isArchived={false}
      mentionSource={source}
    />,
  );
}

const composer = () => screen.getByRole('combobox', { name: 'Message' });
const optionNames = () =>
  screen
    .queryAllByRole('option')
    .map((option) => option.querySelector('[data-slot="mention-name"]')?.textContent);

describe('MessageComposer mentions (UL-253)', () => {
  beforeEach(() => {
    resetComposerDrafts();
  });

  it('opens the member list on @, narrows it while typing and wires the combobox', async () => {
    capturePosts();
    const user = userEvent.setup();
    renderComposer();

    expect(composer()).toHaveAttribute('aria-expanded', 'false');
    await user.type(composer(), '@');
    const list = screen.getByRole('listbox', { name: 'People to mention' });
    expect(optionNames()).toEqual(['Иван Петров', 'Ирина', 'Boris', '@here']);
    expect(composer()).toHaveAttribute('aria-expanded', 'true');
    expect(composer()).toHaveAttribute('aria-controls', list.id);
    expect(composer()).toHaveAttribute('aria-autocomplete', 'list');

    await user.type(composer(), 'И');
    expect(optionNames()).toEqual(['Иван Петров', 'Ирина']);
    const [first] = screen.getAllByRole('option');
    expect(first).toHaveAttribute('aria-selected', 'true');
    expect(composer()).toHaveAttribute('aria-activedescendant', first?.id);

    await user.type(composer(), 'x');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  it('picks with the arrows and Enter without sending, then sends <@userId>', async () => {
    const posts = capturePosts();
    const user = userEvent.setup();
    renderComposer();

    await user.type(composer(), 'привет @И');
    await user.keyboard('{ArrowDown}');
    expect(screen.getAllByRole('option')[1]).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{ArrowUp}{ArrowDown}{Enter}');

    expect(composer()).toHaveValue('привет @Ирина ');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(posts).toEqual([]);

    await user.type(composer(), 'глянь');
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(posts).toEqual([`привет <@${IRINA}> глянь`]);
    });
    expect(composer()).toHaveValue('');
  });

  it('inserts @here as <!here> and a clicked person by id', async () => {
    const posts = capturePosts();
    const user = userEvent.setup();
    renderComposer();

    await user.type(composer(), '@he');
    await user.keyboard('{Tab}');
    await user.type(composer(), '@Bo');
    await user.click(screen.getByRole('option', { name: 'Boris' }));
    expect(composer()).toHaveFocus();
    expect(composer()).toHaveValue('@here @Boris ');

    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(posts).toEqual([`<!here> <@${BORIS}> `]);
    });
  });

  it('closes the list on Escape and keeps it closed for that @', async () => {
    const posts = capturePosts();
    const user = userEvent.setup();
    renderComposer();

    await user.type(composer(), '@Bo');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    await user.type(composer(), 'r');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();

    // Enter now sends what was typed: a name typed by hand is not a mention.
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(posts).toEqual(['@Bor']);
    });

    await user.type(composer(), 'x @');
    expect(screen.getByRole('listbox')).toBeInTheDocument();
  });

  it('sends a fully hand-typed name as text', async () => {
    const posts = capturePosts();
    const user = userEvent.setup();
    renderComposer();

    await user.type(composer(), '@Boris{Escape} hi');
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(posts).toEqual(['@Boris hi']);
    });
  });

  it('forgets a mention whose name was edited away', async () => {
    const posts = capturePosts();
    const user = userEvent.setup();
    renderComposer();

    await user.type(composer(), '@Bo{Enter}');
    await user.type(composer(), '{Backspace}{Backspace}{Backspace}');
    expect(composer()).toHaveValue('@Bor');
    await user.type(composer(), '{Escape}is');
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(posts).toEqual(['@Boris']);
    });
  });

  it('keeps the picked mentions with the channel draft', async () => {
    const posts = capturePosts();
    const user = userEvent.setup();
    const { rerender } = renderComposer();

    await user.type(composer(), '@Bo{Enter}');
    rerender(
      <MessageComposer
        channelId={OTHER_CHANNEL}
        channelName="other"
        isArchived={false}
        mentionSource={people}
      />,
    );
    expect(composer()).toHaveValue('');
    rerender(
      <MessageComposer
        channelId={CHANNEL}
        channelName="general"
        isArchived={false}
        mentionSource={people}
      />,
    );
    expect(composer()).toHaveValue('@Boris ');

    await user.click(composer());
    await user.keyboard('{End}{Enter}');
    await waitFor(() => {
      expect(posts).toEqual([`<@${BORIS}> `]);
    });
  });

  it('keeps an Escape for one channel out of another', async () => {
    capturePosts();
    const user = userEvent.setup();
    const { rerender } = renderComposer();

    await user.type(composer(), '@');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();

    rerender(
      <MessageComposer
        channelId={OTHER_CHANNEL}
        channelName="other"
        isArchived={false}
        mentionSource={people}
      />,
    );
    await user.type(composer(), '@');
    expect(screen.getByRole('listbox')).toBeInTheDocument();
  });

  it('tells apart and mentions the right one of two people with the same name', async () => {
    const posts = capturePosts();
    const user = userEvent.setup();
    renderComposer({
      kind: 'people',
      people: [
        { userId: IVAN, name: 'Ann' },
        { userId: IRINA, name: 'Ann' },
      ],
      offerHere: false,
    });

    await user.type(composer(), '@An');
    expect(optionNames()).toEqual(['Ann (1)', 'Ann (2)']);
    await user.keyboard('{Enter}');
    await user.type(composer(), 'and @An');
    await user.keyboard('{ArrowDown}{Enter}');
    expect(composer()).toHaveValue('@Ann (1) and @Ann (2) ');

    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(posts).toEqual([`<@${IVAN}> and <@${IRINA}> `]);
    });
  });

  it('does not suggest inside code', async () => {
    capturePosts();
    const user = userEvent.setup();
    renderComposer();

    await user.type(composer(), '`@');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  it('loads a project channel roster on the first @, without the author', async () => {
    capturePosts();
    let rosterReads = 0;
    server.use(
      http.get('*/api/workspaces/acme/channels/:channelId/members', () => {
        rosterReads += 1;
        return HttpResponse.json({
          canInvite: false,
          inviteCandidates: [],
          members: [
            { userId: ME, name: 'Me', role: 'MEMBER', canRemove: false },
            { userId: IVAN, name: 'Иван Петров', role: 'ADMIN', canRemove: false },
          ],
        });
      }),
    );
    const user = userEvent.setup();
    renderComposer({ kind: 'channel', workspaceSlug: 'acme' });

    await user.type(composer(), 'hello');
    expect(rosterReads).toBe(0);

    await user.type(composer(), ' @');
    await waitFor(() => {
      expect(optionNames()).toEqual(['Иван Петров', '@here']);
    });
    expect(rosterReads).toBe(1);

    // A second mention reuses the roster it just read.
    await user.type(composer(), '{Escape} and @');
    expect(optionNames()).toEqual(['Иван Петров', '@here']);
    expect(rosterReads).toBe(1);
  });
});
