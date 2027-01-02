import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { io } from 'socket.io-client';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHANNEL_REMOVED_EVENT, type ListChannelsResponse } from '@app/contracts';
import { askCatchUp } from '@/entities/ai-request';
import { useChannelAccessEvents } from '@/entities/channel';
import {
  createQueryClient,
  ensureSocketSession,
  getAiRequestGetQueryKey,
  getChannelListQueryKey,
  resetConnectionStore,
  resetSocket,
  signOut,
  type AiRequest,
} from '@/shared/api';
import { AI_REQUEST_MOCK_ID, aiOfferedHandler, aiRequestMock } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import type { Locale } from '@/shared/i18n';
import { holdAnswer, renderWithApi, startTestSession } from '@/shared/lib/testing';
import { getAskDraft, resetAskDrafts, updateAskDraft } from '../model/ask-drafts';
import { readStoredRequestId, rememberCatchUp, storeRequestId } from '../model/stored-request';
import { AiPanel } from './ai-panel';

const nav = vi.hoisted(() => ({ pathname: '/channel' }));
vi.mock('next/navigation', async (original) => ({
  ...(await original<object>()),
  usePathname: () => nav.pathname,
}));
vi.mock('socket.io-client', () => ({ io: vi.fn() }));

const SLUG = 'team';
const CHANNEL = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f';
const LIST = getChannelListQueryKey(SLUG, 'WEB');
const id = (n: number) => AI_REQUEST_MOCK_ID.slice(0, -2) + String(n).padStart(2, '0');
const QA = id(99);

/** What `GET /ai/requests/:id` knows. */
let requests: Record<string, AiRequest>;
let posts: {
  kind: string;
  scope: AiRequest['scope'];
  afterSeq?: string;
  clientRequestId: string;
}[];
/** How a new request is answered; by default it is taken and has finished by the first read. */
let respond: () => Response | Promise<Response>;
/** What a new request comes to. */
let outcome: Parameters<typeof aiRequestMock>[0];
let listeners: Map<string, Set<(payload: unknown) => void>>;

const accepted = () => {
  const post = posts.at(-1)!;
  const { kind, scope, afterSeq } = post;
  const request = { id: id(posts.length), kind, scope, afterSeq, question: null } as AiRequest;
  requests[request.id] = { ...aiRequestMock(outcome), ...request };
  return HttpResponse.json({ ...aiRequestMock('queued'), ...request }, { status: 201 });
};
const refused = (status: number, code: string, more = {}) =>
  HttpResponse.json({ statusCode: status, code, message: 'no', ...more }, { status });

const NAME = 'secret-launch';
const channels = () =>
  [{ id: CHANNEL, name: NAME, type: 'PRIVATE' }] as unknown as ListChannelsResponse;

function Page({ slug = SLUG }: { slug?: string }) {
  useChannelAccessEvents();
  return (
    <>
      <AiPanel key={slug} workspaceSlug={slug} />
      <button type="button">Opener</button>
    </>
  );
}

function open({ locale }: { locale?: Locale } = {}) {
  const queryClient = createQueryClient({ retry: false });
  queryClient.setQueryData(LIST, channels());
  return renderWithApi(<Page />, { queryClient, locale });
}

type View = ReturnType<typeof open>;
const opener = () => screen.getByRole('button', { name: 'Opener', hidden: true });
const press = (afterSeq = '120') => {
  act(() => {
    askCatchUp({ workspaceSlug: SLUG, channelId: CHANNEL, afterSeq, openedFrom: opener() });
  });
};
const button = (name: string) => screen.getByRole('button', { name });
const click = (name: string) => userEvent.click(button(name));
const summary = () => screen.findByText(/Запуск перенесли/);
const heading = () =>
  screen.queryByRole('heading', { level: 3, name: 'What you missed in the channel' });
/** Nowhere: not in a text, and not in a label. */
const expectNoName = () => {
  expect(heading()).toBeInTheDocument();
  expect(document.documentElement.outerHTML).not.toContain(NAME);
};
const lose = () => {
  act(() => {
    listeners.get(CHANNEL_REMOVED_EVENT)?.forEach((listener) => {
      listener({ channelIds: [CHANNEL] });
    });
  });
};
const close = async () => {
  await userEvent.keyboard('{Escape}');
  await waitFor(() => {
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
};

describe('AiPanel: "Catch me up" from a channel (UL-947)', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    resetAskDrafts();
    resetConnectionStore();
    resetSocket();
    listeners = new Map();
    const socket = {
      on: (event: string, listener: (payload: unknown) => void) => {
        listeners.set(event, (listeners.get(event) ?? new Set()).add(listener));
      },
      off: (event: string, listener: (payload: unknown) => void) => {
        listeners.get(event)?.delete(listener);
      },
      io: { on: () => undefined, off: () => undefined },
      active: true,
      connect: () => undefined,
      disconnect: () => undefined,
    };
    vi.mocked(io).mockReturnValue(socket as unknown as ReturnType<typeof io>);
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    Element.prototype.scrollIntoView = () => undefined;
    requests = {};
    posts = [];
    nav.pathname = '/channel';
    respond = accepted;
    outcome = 'catch-up';
    server.use(
      aiOfferedHandler(),
      http.post('*/api/ai/requests', async ({ request }) => {
        posts.push((await request.json()) as (typeof posts)[number]);
        return respond();
      }),
      http.get('*/api/ai/requests/:requestId', ({ params }) => {
        const found = requests[String(params.requestId)];
        return found ? HttpResponse.json(found) : new HttpResponse(null, { status: 404 });
      }),
      http.get('*/api/workspaces/team/projects/WEB/channels', () => HttpResponse.json([])),
    );
    startTestSession();
    ensureSocketSession();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('opens on the summary, asked once for the channel and the position', async () => {
    renderWithApi(
      <StrictMode>
        <Page />
      </StrictMode>,
    );
    press('9007199254740993');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await summary();
    expect(posts).toEqual([
      {
        kind: 'CATCHUP',
        scope: { type: 'CHANNEL', workspaceSlug: SLUG, channelId: CHANNEL },
        afterSeq: '9007199254740993',
        clientRequestId: expect.stringMatching(/^[\da-f-]{36}$/) as string,
      },
    ]);
    // Each point has its source.
    expect(screen.getAllByRole('link', { name: /^Source \d/ })).toHaveLength(2);
  });

  it('opens the same summary at a second press, and asks for another position', async () => {
    const view = open();
    press();
    await summary();
    await close();
    press();
    await summary();
    expect(posts).toHaveLength(1);

    // Also when the memory of the page is gone.
    await close();
    resetAskDrafts();
    view.queryClient.removeQueries({ queryKey: getAiRequestGetQueryKey(id(1)) });
    press();
    await summary();
    expect(posts).toHaveLength(1);

    await close();
    press('130');
    await waitFor(() => {
      expect(readStoredRequestId(SLUG)).toBe(id(2));
    });
    expect(posts.map(({ afterSeq }) => afterSeq)).toEqual(['120', '130']);

    // The first one waits behind the second and is still not asked again.
    await close();
    press();
    await summary();
    expect(readStoredRequestId(SLUG)).toBe(id(1));
    expect(posts).toHaveLength(2);
  });

  it.each(['error', 'cancelled'] as const)('asks anew after a summary that %s', async (state) => {
    outcome = state;
    open();
    press();
    await screen.findByText(state === 'error' ? /too long|assistant/i : /was cancelled/);
    await close();
    outcome = 'catch-up';
    press();
    await summary();
    expect(posts).toHaveLength(2);
    expect(posts[0]?.clientRequestId).not.toBe(posts[1]?.clientRequestId);
    // The failed one is not kept as an earlier question.
    await click('New question');
    expect(screen.queryByRole('button', { name: /^Back to/ })).not.toBeInTheDocument();
  });

  it('opens what a Retry has brought, and asks anew once the person has let go of it', async () => {
    outcome = 'error';
    open();
    press();
    const retry = await screen.findByRole('button', { name: 'Retry' });
    outcome = 'catch-up';
    await userEvent.click(retry);
    await summary();
    expect(posts.map(({ afterSeq }) => afterSeq)).toEqual(['120', '120']);
    await close();
    press();
    await summary();
    expect(posts).toHaveLength(2);

    await click('New question');
    await close();
    press();
    await summary();
    expect(posts).toHaveLength(3);
  });

  it('keeps the question on screen and the typed text', async () => {
    requests[QA] = { ...aiRequestMock('running'), id: QA, question: 'An earlier question' };
    storeRequestId(SLUG, QA);
    updateAskDraft(SLUG, { text: 'Half a question' });
    open();
    press();
    await summary();
    await click('New question');
    expect(screen.getByRole('textbox')).toHaveValue('Half a question');
    await click('Back to the earlier question');
    expect(await screen.findByText('An earlier question')).toBeInTheDocument();
  });

  it('only opens the panel while a question is on its way', async () => {
    const held = holdAnswer(accepted);
    respond = held.handler;
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'AI assistant' }));
    await userEvent.type(screen.getByRole('textbox'), 'Why?{Control>}{Enter}{/Control}');
    await held.asked;
    await close();
    press();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    held.answer();
    await waitFor(() => {
      expect(readStoredRequestId(SLUG)).toBe(id(1));
    });
    expect(posts.map(({ kind }) => kind)).toEqual(['QA']);
    // Nor is one left waiting behind the question.
    expect(getAskDraft(SLUG).catchUp).toBeNull();
  });

  it('says that it was not sent, and sends it again under the same key', async () => {
    const held = holdAnswer(() => HttpResponse.error());
    respond = held.handler;
    open();
    opener().focus();
    press();
    // On the state, not on a button that a held Enter would press.
    expect(screen.getByText('Sending the request').closest('[tabindex="-1"]')).toHaveFocus();
    held.answer();
    expect(await screen.findByRole('alert')).toHaveTextContent(/Couldn’t send/);
    expect(heading()).toBeInTheDocument();
    expect(screen.getByRole('alert').parentElement).toHaveFocus();
    await click('Retry');
    await waitFor(() => {
      expect(posts).toHaveLength(2);
    });
    await screen.findByRole('alert');
    expect(screen.getByRole('alert').parentElement).toHaveFocus();

    // Another position in between has a key of its own.
    await close();
    press('130');
    await screen.findByRole('alert');
    await close();
    respond = accepted;
    press();
    await summary();
    const keys = posts.map(({ clientRequestId }) => clientRequestId);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(keys[3]).toBe(keys[0]);
    expect(getAskDraft(SLUG).catchUp).toBeNull();
  });

  it('waits out the rate limit, also at another press', async () => {
    respond = () => refused(429, 'request.rate_limited', { retryAfterMs: 120_000 });
    open();
    press();
    expect(await screen.findByText('You can ask again in 2 minutes.')).toBeInTheDocument();
    expect(button('Retry')).toBeDisabled();
    await close();
    press('130');
    expect(screen.getByText(/You can ask again in/)).toBeInTheDocument();
    expect(posts).toHaveLength(1);
    await click('New question');
    expect(screen.getByRole('textbox')).toBeInTheDocument();
  });

  it.each([
    ['catch-up', null],
    [
      'catch-up-capped',
      'Based on 60 of 340 missed messages. The rest did not fit or have no text.',
    ],
    ['nothing-missed', null],
  ] as const)('says how much the summary covers (%s)', async (state, line) => {
    outcome = state;
    open();
    press();
    const text = await screen.findByText(
      state === 'nothing-missed' ? 'Вы ничего не пропустили.' : /Запуск перенесли/,
    );
    const shown = within(
      screen.getByRole('region', { name: 'What you missed in the channel' }),
    ).queryByText(/missed messages|no text/);
    expect(shown?.textContent ?? null).toBe(line);
    // Above the points, so that it moves none of their links.
    if (shown) expect(shown.compareDocumentPosition(text)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it.each([
    ['en', 1, 'You missed 1 message, but there is no text to summarize.'],
    ['en', 3, 'You missed 3 messages, but there is no text to summarize.'],
    ['ru', 1, 'Вы пропустили 1 сообщение, но в нём нет текста для пересказа.'],
    ['ru', 3, 'Вы пропустили 3 сообщения, но в них нет текста для пересказа.'],
    ['ru', 5, 'Вы пропустили 5 сообщений, но в них нет текста для пересказа.'],
    ['ru', 21, 'Вы пропустили 21 сообщение, но в них нет текста для пересказа.'],
  ] as const)('says that what was missed has no text (%s, %i)', async (locale, missed, line) => {
    open({ locale });
    respond = () => {
      const response = accepted();
      Object.assign(requests[id(1)]!.result!.catchup!, { missed, covered: 0 });
      return response;
    };
    press();
    expect(await screen.findByText(line)).toBeInTheDocument();
  });

  it('takes the summary away at once when the channel is lost', async () => {
    open();
    press();
    await summary();
    const { scope, kind } = requests[id(1)]!;
    requests[id(1)] = { ...aiRequestMock('hidden'), id: id(1), scope, kind };
    // The list still has the channel: its read comes later than the refusal.
    server.use(
      http.get('*/api/workspaces/team/projects/WEB/channels', () => HttpResponse.json(channels())),
    );
    lose();
    await waitFor(() => {
      expect(screen.queryByText(/Запуск перенесли/)).not.toBeInTheDocument();
    });
    expect(await screen.findByText(/The answer is hidden/)).toBeInTheDocument();
    expectNoName();
  });

  describe('with a stored request whose state is not known', () => {
    /** The answers to the reads, one by one; the last one stays. */
    let reads: (() => Response | Promise<Response>)[];
    let readCount: number;
    const state = (name: Parameters<typeof aiRequestMock>[0]) => () => {
      const scope = { type: 'CHANNEL', workspaceSlug: SLUG, channelId: CHANNEL };
      const old = { id: OLD, kind: 'CATCHUP', scope, afterSeq: '120', question: null };
      return HttpResponse.json({ ...aiRequestMock(name), ...old });
    };
    const OLD = id(50);

    beforeEach(() => {
      storeRequestId(SLUG, OLD);
      rememberCatchUp(SLUG, `${CHANNEL}:120`, OLD);
      readCount = 0;
      server.use(
        http.get(`*/api/ai/requests/${OLD}`, () => {
          readCount += 1;
          return (reads.length > 1 ? reads.shift()! : reads[0]!)();
        }),
      );
    });

    it.each([
      ['failed', state('error')],
      ['cancelled', state('cancelled')],
      ['gone', () => new HttpResponse(null, { status: 404 })],
    ] as const)('asks anew within the press when it is %s', async (_name, read) => {
      const held = holdAnswer(read);
      reads = [held.handler];
      open();
      press();
      await held.asked;
      // A second press in between is the same one.
      press();
      expect(posts).toEqual([]);
      held.answer();
      await summary();
      expect(posts).toHaveLength(1);
      expect(readStoredRequestId(SLUG)).toBe(id(1));
      // The old one is not kept as an earlier question.
      await click('New question');
      expect(screen.queryByRole('button', { name: /^Back to/ })).not.toBeInTheDocument();
    });

    it.each(['catch-up', 'hidden', 'queued', 'running'] as const)(
      'opens it without a new one when it is %s',
      async (name) => {
        reads = [state(name)];
        open();
        press();
        await waitFor(() => {
          expect(heading()).toBeInTheDocument();
        });
        expect(readStoredRequestId(SLUG)).toBe(OLD);
        expect(posts).toEqual([]);
      },
    );

    it.each([
      ['no network', () => HttpResponse.error()],
      ['403', () => refused(403, 'auth.forbidden')],
      ['429', () => refused(429, 'request.rate_limited', { retryAfterMs: 50 })],
      ['503', () => refused(503, 'server.unavailable')],
    ] as const)(
      'sends nothing blindly after a failed read (%s)',
      async (_name, failure) => {
        reads = [failure, state('error')];
        open();
        press();
        await waitFor(() => {
          expect(readCount).toBe(1);
        });
        await act(() => new Promise((done) => setTimeout(done, 100)));
        expect(posts).toEqual([]);
        expect(button('New question')).toBeEnabled();
        // The next read is the usual one, and only it decides.
        await waitFor(
          () => {
            expect(readCount).toBe(2);
          },
          { timeout: 5000 },
        );
        await summary();
        expect(posts).toHaveLength(1);
      },
      10_000,
    );

    it('asks anew when it failed since the panel last looked, but not when it fails later', async () => {
      reads = [state('running')];
      const { queryClient } = open();
      press();
      await screen.findByRole('button', { name: 'Cancel' });
      act(() => {
        queryClient.setQueryData(getAiRequestGetQueryKey(OLD), {
          ...aiRequestMock('error'),
          id: OLD,
        });
      });
      expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
      expect(posts).toEqual([]);

      act(() => {
        queryClient.setQueryData(getAiRequestGetQueryKey(OLD), {
          ...aiRequestMock('running'),
          id: OLD,
        });
      });
      await close();
      reads = [state('error')];
      press();
      await summary();
      expect(posts).toHaveLength(1);
    });

    it('does not ask anew for one that the person cancels meanwhile', async () => {
      const held = holdAnswer(state('cancelled'));
      reads = [held.handler];
      server.use(http.post(`*/api/ai/requests/${OLD}/cancel`, state('cancelled')));
      const { queryClient } = open();
      queryClient.setQueryData(getAiRequestGetQueryKey(OLD), {
        ...aiRequestMock('running'),
        id: OLD,
      });
      press();
      await held.asked;
      await click('Cancel');
      expect(await screen.findByText(/was cancelled/)).toBeInTheDocument();
      held.answer();
      expect(posts).toEqual([]);
    });

    it.each([
      [
        'another workspace',
        (view: View) => {
          view.rerender(<Page slug="other-team" />);
        },
      ],
      [
        'another channel',
        (view: View) => {
          nav.pathname = '/other';
          view.rerender(<Page />);
        },
      ],
      [
        'the end of the session',
        async () => {
          await signOut().catch(() => undefined);
        },
      ],
      ['"New question"', () => click('New question')],
      ['the panel closed', () => close()],
    ] as const)('drops the late state after %s', async (_name, leave) => {
      const held = holdAnswer(state('error'));
      reads = [held.handler];
      server.use(http.post('*/api/auth/logout', () => new HttpResponse(null, { status: 204 })));
      const view = open();
      press();
      await held.asked;
      await act(async () => {
        await leave(view);
      });
      held.answer();
      await act(() => new Promise((done) => setTimeout(done, 50)));
      expect(posts).toEqual([]);
    });

    it('does not ask anew when the person comes back to it', async () => {
      const held = holdAnswer(state('error'));
      reads = [held.handler, state('error')];
      open();
      press();
      await held.asked;
      await click('New question');
      await click('Back to the earlier question');
      held.answer();
      expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
      expect(posts).toEqual([]);
    });

    it('does not take the failure of a newer one for its own', async () => {
      const held = holdAnswer(state('error'));
      reads = [held.handler];
      outcome = 'error';
      open();
      press();
      await held.asked;
      press('130');
      expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
      expect(readStoredRequestId(SLUG)).toBe(id(1));
      expect(posts.map(({ afterSeq }) => afterSeq)).toEqual(['130']);
      held.answer();
    });

    it('drops the late state after a press for another position', async () => {
      const held = holdAnswer(state('error'));
      reads = [held.handler];
      open();
      press();
      await held.asked;
      press('130');
      await summary();
      held.answer();
      await act(() => new Promise((done) => setTimeout(done, 50)));
      expect(posts.map(({ afterSeq }) => afterSeq)).toEqual(['130']);
      expect(readStoredRequestId(SLUG)).toBe(id(1));
    });
  });

  it('asks under a new key after "New question", which waits for the answer to come', async () => {
    const held = holdAnswer(() => HttpResponse.error());
    respond = held.handler;
    open();
    press();
    await held.asked;
    // So no answer can come after it and bring the key or the request back.
    expect(button('New question')).toBeDisabled();
    held.answer();
    await screen.findByRole('alert');
    await click('New question');
    expect(getAskDraft(SLUG).retryKeys).toEqual({});
    await close();
    respond = accepted;
    press();
    await summary();
    expect(posts).toHaveLength(2);
    expect(posts[1]?.clientRequestId).not.toBe(posts[0]?.clientRequestId);
  });

  // The cached list still has the channel: it is not read again, or that read fails.
  describe('names no lost channel anywhere', () => {
    const notFound = () => refused(404, 'channel.not_found');

    it('when a refused catch-up is asked again, by Retry or by another press', async () => {
      respond = notFound;
      open();
      press();
      await screen.findByRole('alert');
      expectNoName();
      const retried = holdAnswer(notFound);
      respond = retried.handler;
      await click('Retry');
      await retried.asked;
      expectNoName();
      retried.answer();
      await screen.findByRole('alert');
      await click('New question');
      await close();
      const pressed = holdAnswer(notFound);
      respond = pressed.handler;
      press();
      await pressed.asked;
      expectNoName();
      pressed.answer();
      await screen.findByRole('alert');
    });

    it('when it is lost before there is a request', async () => {
      const held = holdAnswer(() => HttpResponse.error());
      respond = held.handler;
      open();
      press();
      await held.asked;
      lose();
      expectNoName();
      held.answer();
      await screen.findByRole('alert');
      expectNoName();
    });

    it.each([
      ['running', 'Cancel'],
      ['error', 'Retry'],
      ['cancelled', 'New question'],
    ] as const)('when it is lost with the request %s', async (state, action) => {
      outcome = state;
      open();
      press();
      await screen.findByRole('button', { name: action });
      await waitFor(expectNoName);
      lose();
      await waitFor(expectNoName);
    });

    it('when a hidden summary is let go of and asked for again', async () => {
      outcome = 'hidden';
      open();
      press();
      await screen.findByText(/The answer is hidden/);
      expectNoName();
      await click('New question');
      await close();
      const held = holdAnswer(accepted);
      respond = held.handler;
      press();
      await held.asked;
      expectNoName();
      held.answer();
      await screen.findByText(/The answer is hidden/);
    });
  });

  it('gives the focus back to what was pressed', async () => {
    open();
    press();
    await summary();
    await close();
    expect(opener()).toHaveFocus();
    // Opened by its own button, it goes back there.
    await userEvent.click(await screen.findByRole('button', { name: 'AI assistant' }));
    await close();
    expect(button('AI assistant')).toHaveFocus();
  });

  it('leaves a press of another workspace or of an ended session alone', async () => {
    const waiting = { channelId: CHANNEL, afterSeq: '120', openedFrom: null };
    askCatchUp({ ...waiting, workspaceSlug: SLUG });
    // The reader went to another workspace before the code of the panel came, and back.
    const view = renderWithApi(<Page slug="other-team" />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    view.rerender(<Page />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    view.unmount();
    askCatchUp({ ...waiting, workspaceSlug: SLUG });
    server.use(http.post('*/api/auth/logout', () => new HttpResponse(null, { status: 204 })));
    await signOut().catch(() => undefined);
    startTestSession();
    open();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(posts).toEqual([]);
  });

  it('carries out a press made before its code has loaded', async () => {
    askCatchUp({ workspaceSlug: SLUG, channelId: CHANNEL, afterSeq: '120', openedFrom: null });
    open();
    await summary();
    expect(posts).toHaveLength(1);
    expect(getAskDraft(SLUG).sending).toBe(false);
  });
});
