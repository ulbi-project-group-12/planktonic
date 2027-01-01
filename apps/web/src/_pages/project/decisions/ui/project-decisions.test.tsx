import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHANNEL_REMOVED_EVENT } from '@app/contracts';
import { server } from '@/shared/api-mocks-node';
import { createQueryClient, getDecisionListQueryKey, getSocket, sessionStore } from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
import { ProjectDecisions } from './project-decisions';

// jsdom does not implement scrollIntoView; the window calls it to show a refusal.
(Element.prototype as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;

const SLUG = 'team';
const KEY = 'WEB';
const url = `/api/workspaces/${SLUG}/projects/${KEY}/decisions`;
const CHANNEL_ID = '0198e99f-5b4d-7b3f-b58f-0e675c876ec3';
const MESSAGE_ID = '0198e99f-5b4d-7b3f-b58f-0e675c876ec4';

const decision = (overrides: Record<string, unknown> = {}) => ({
  id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
  projectKey: KEY,
  title: 'Use PostgreSQL',
  body: 'Transactions and JSONB.',
  status: 'ACCEPTED',
  author: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2', name: 'Ann' },
  createdAt: '2026-12-10T09:00:00.000Z',
  sourceMessage: {
    messageId: MESSAGE_ID,
    channelId: CHANNEL_ID,
    deleted: false,
    channelReadable: true,
  },
  sourceThread: null,
  supersedes: null,
  supersedeReason: null,
  supersededBy: null,
  ...overrides,
});

const HIDDEN_PLACE = { channelId: null, deleted: false, channelReadable: false };
const HIDDEN_SOURCE = { messageId: null, ...HIDDEN_PLACE };

describe('ProjectDecisions', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
  });

  it('shows title, description, author, date and the link to the source message', async () => {
    server.use(http.get(url, () => HttpResponse.json([decision()])));
    renderWithApi(<ProjectDecisions workspaceSlug={SLUG} projectKey={KEY} />, { locale: 'en' });

    expect(await screen.findByRole('heading', { name: 'Use PostgreSQL' })).toBeInTheDocument();
    expect(screen.getByText('Transactions and JSONB.')).toBeInTheDocument();
    expect(screen.getByText(/^Ann · /)).toHaveTextContent(/2026/);
    expect(screen.getByRole('link', { name: 'Open the discussion' })).toHaveAttribute(
      'href',
      `/workspaces/${SLUG}/channels/${CHANNEL_ID}?message=${MESSAGE_ID}`,
    );
  });

  it('offers no link to a channel the reader cannot read', async () => {
    server.use(
      http.get(url, () =>
        HttpResponse.json([
          decision({
            sourceMessage: HIDDEN_SOURCE,
          }),
        ]),
      ),
    );
    renderWithApi(<ProjectDecisions workspaceSlug={SLUG} projectKey={KEY} />, { locale: 'en' });

    expect(
      await screen.findByText('The discussion is in a channel you can’t read'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Open the discussion/ })).not.toBeInTheDocument();
  });

  describe('the source of a decision (UL-378)', () => {
    const open = { channelId: CHANNEL_ID, deleted: false, channelReadable: true };
    const message = (place: object) => ({ sourceMessage: { messageId: MESSAGE_ID, ...place } });
    const thread = (place: object) => ({
      sourceMessage: null,
      sourceThread: { rootId: MESSAGE_ID, ...place },
    });
    const channelPath = `/workspaces/${SLUG}/channels/${CHANNEL_ID}`;
    const DELETED = 'The source message was deleted';
    const NO_ACCESS = 'The discussion is in a channel you can’t read';
    const hiddenThread = { sourceMessage: null, sourceThread: { ...HIDDEN_PLACE, rootId: null } };

    it.each([
      ['a message', message(open), null, ['Open the discussion', `?message=${MESSAGE_ID}`]],
      [
        'a deleted message: its replies are still there',
        message({ ...open, deleted: true }),
        DELETED,
        ['Open the discussion', `?message=${MESSAGE_ID}`],
      ],
      ['a hidden message', { sourceMessage: HIDDEN_SOURCE }, NO_ACCESS, null],
      ['a thread', thread(open), null, ['Open the thread', `?thread=${MESSAGE_ID}`]],
      [
        'a thread whose first message is deleted: the replies are still there',
        thread({ ...open, deleted: true }),
        DELETED,
        ['Open the thread', `?thread=${MESSAGE_ID}`],
      ],
      ['a hidden thread', hiddenThread, NO_ACCESS, null],
    ] as const)('shows %s', async (_name, source, text, link) => {
      server.use(http.get(url, () => HttpResponse.json([decision(source)])));
      renderWithApi(<ProjectDecisions workspaceSlug={SLUG} projectKey={KEY} />, { locale: 'en' });
      await screen.findByText('Transactions and JSONB.');

      const texts = [DELETED, NO_ACCESS].filter((known) => screen.queryByText(known) !== null);
      expect(texts).toEqual(text === null ? [] : [text]);
      const links = screen
        .queryAllByRole('link')
        .map((element) => [element.textContent, element.getAttribute('href')]);
      expect(links).toEqual(link === null ? [] : [[link[0], `${channelPath}${link[1]}`]]);
    });
  });

  it('takes the link away while the page is open when the reader loses the channel', async () => {
    let answer = decision();
    server.use(http.get(url, () => HttpResponse.json([answer])));
    const on = vi.spyOn(getSocket(), 'on');
    renderWithApi(<ProjectDecisions workspaceSlug={SLUG} projectKey={KEY} />, { locale: 'en' });
    expect(await screen.findByRole('link', { name: 'Open the discussion' })).toBeInTheDocument();

    answer = decision({ sourceMessage: HIDDEN_SOURCE });
    const listener = on.mock.calls.find(([event]) => event === CHANNEL_REMOVED_EVENT)?.[1] as
      ((payload: unknown) => void) | undefined;
    act(() => listener?.({ channelIds: [CHANNEL_ID] }));

    expect(
      await screen.findByText('The discussion is in a channel you can’t read'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open the discussion' })).not.toBeInTheDocument();
    expect(screen.getByText('Transactions and JSONB.')).toBeInTheDocument();
  });

  it('reads the list again on a new visit, however fresh the cached one is', async () => {
    let answer = decision();
    server.use(http.get(url, () => HttpResponse.json([answer])));
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(getDecisionListQueryKey(SLUG, KEY), [decision()]);
    answer = decision({ sourceMessage: HIDDEN_SOURCE });
    renderWithApi(<ProjectDecisions workspaceSlug={SLUG} projectKey={KEY} />, {
      locale: 'en',
      queryClient,
    });

    expect(
      await screen.findByText('The discussion is in a channel you can’t read'),
    ).toBeInTheDocument();
  });

  it('shows an empty state', async () => {
    server.use(http.get(url, () => HttpResponse.json([])));
    renderWithApi(<ProjectDecisions workspaceSlug={SLUG} projectKey={KEY} />, { locale: 'en' });

    expect(await screen.findByText(/No decisions yet/)).toBeInTheDocument();
  });

  it('tells a reader outside the project that the decisions are not theirs to see', async () => {
    server.use(
      http.get(url, () =>
        HttpResponse.json(
          {
            statusCode: 403,
            code: 'decision.read_forbidden',
            message: 'Decision read forbidden',
            error: 'Forbidden',
          },
          { status: 403 },
        ),
      ),
    );
    renderWithApi(<ProjectDecisions workspaceSlug={SLUG} projectKey={KEY} />, { locale: 'en' });

    expect(
      await screen.findByRole('heading', { name: 'You can’t see the decisions of this project' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to project' })).toBeInTheDocument();
  });
});

const OLD = { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1', title: 'Use PostgreSQL' };
const NEW = { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec9', title: 'Use MySQL' };
const replacedPair = () => [
  decision({
    ...NEW,
    body: 'New.',
    supersedes: OLD,
    supersedeReason: 'Licence',
    sourceMessage: null,
  }),
  decision({ status: 'SUPERSEDED', supersededBy: NEW }),
];

describe('replacing a decision (UL-379)', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
  });

  it('shows the current decision with the one it replaced, linked both ways', async () => {
    server.use(http.get(url, () => HttpResponse.json(replacedPair())));
    renderWithApi(<ProjectDecisions workspaceSlug={SLUG} projectKey={KEY} />);

    // One card on top; the old decision is inside it and cannot be replaced again.
    expect(await screen.findAllByRole('heading', { level: 2 })).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 2, name: NEW.title })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^Replace the decision/ })).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'Replaces “Use PostgreSQL”' })).toHaveAttribute(
      'href',
      `#decision-${OLD.id}`,
    );

    const old = screen.getByRole('heading', { level: 4, name: OLD.title }).closest('li')!;
    expect(old).toHaveAttribute('id', `decision-${OLD.id}`);
    expect(within(old).getByText('Replaced')).toBeInTheDocument();
    expect(within(old).getByText(/^Ann · /)).toBeInTheDocument();
    expect(within(old).getByText('Why it was replaced: Licence')).toBeInTheDocument();
    expect(within(old).getByRole('link', { name: 'Replaced by “Use MySQL”' })).toHaveAttribute(
      'href',
      `#decision-${NEW.id}`,
    );
    // The history keeps the old text and the way to its discussion.
    expect(within(old).getByText('Transactions and JSONB.')).toBeInTheDocument();
    expect(within(old).getByText('Open the discussion')).toBeInTheDocument();
  });

  it('names the replaced decision without a link when it is not on the page', async () => {
    server.use(http.get(url, () => HttpResponse.json(replacedPair().slice(0, 1))));
    renderWithApi(<ProjectDecisions workspaceSlug={SLUG} projectKey={KEY} />);

    expect(await screen.findByText('Replaces “Use PostgreSQL”')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /^Replaces/ })).not.toBeInTheDocument();
  });

  it('gives the focus back to the button on Escape', async () => {
    server.use(http.get(url, () => HttpResponse.json([decision()])));
    const user = userEvent.setup();
    renderWithApi(<ProjectDecisions workspaceSlug={SLUG} projectKey={KEY} />);

    const button = await screen.findByRole('button', {
      name: 'Replace the decision “Use PostgreSQL”',
    });
    button.focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('dialog', { name: 'Replace the decision' })).toBeInTheDocument();
    await user.keyboard('{Escape}');

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(button).toHaveFocus();
    });
  });

  it('shows the new decision after a replacement and keeps the focus on its card', async () => {
    let list = [decision()];
    server.use(
      http.get(url, () => HttpResponse.json(list)),
      http.post(`${url}/${OLD.id}/supersede`, () => {
        list = replacedPair();
        return HttpResponse.json(list[0], { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<ProjectDecisions workspaceSlug={SLUG} projectKey={KEY} />);

    await user.click(await screen.findByRole('button', { name: /^Replace the decision/ }));
    await user.type(await screen.findByLabelText(/^Why the decision changed/), 'Licence');
    await user.click(screen.getByRole('button', { name: 'Replace decision' }));

    expect(
      await screen.findByRole('button', { name: 'Replace the decision “Use MySQL”' }),
    ).toHaveFocus();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it.each([
    [
      'the list shows the replacement of somebody faster',
      409,
      'decision.already_superseded',
      () => HttpResponse.json(replacedPair()),
      'Use MySQL',
      () => screen.getByRole('button', { name: 'Replace the decision “Use MySQL”' }),
    ],
    [
      'the list gives way to a refusal',
      403,
      'decision.write_forbidden',
      () =>
        HttpResponse.json(
          { statusCode: 403, code: 'decision.read_forbidden', message: 'No', error: 'Forbidden' },
          { status: 403 },
        ),
      'You can’t see the decisions of this project',
      () => screen.getByRole('heading', { level: 1 }),
    ],
  ])('keeps the typed text when %s', async (_name, status, code, nextList, heading, focused) => {
    let refused = false;
    server.use(
      http.get(url, () => (refused ? nextList() : HttpResponse.json([decision()]))),
      http.post(`${url}/${OLD.id}/supersede`, () => {
        refused = true;
        return HttpResponse.json(
          { statusCode: status, code, message: 'Refused', error: 'Error' },
          { status },
        );
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<ProjectDecisions workspaceSlug={SLUG} projectKey={KEY} />);

    await user.click(await screen.findByRole('button', { name: /^Replace the decision/ }));
    await user.type(await screen.findByLabelText(/^Why the decision changed/), 'My long reason');
    await user.click(screen.getByRole('button', { name: 'Replace decision' }));

    // Behind the window (hidden from the accessibility tree) the list has changed.
    expect(await screen.findByRole('heading', { name: heading, hidden: true })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByLabelText(/^Why the decision changed/)).toHaveValue('My long reason');

    // The focus goes back to the button, or to the heading if the button is gone.
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(focused()).toHaveFocus();
    });
  });
});
