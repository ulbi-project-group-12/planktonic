import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { errorMessage } from '@app/contracts';
import { AI_REQUEST_MOCK_ID, aiRequestHandlers, aiRequestMock } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { askCatchUp } from '@/entities/ai-request';
import { getAiRequestGetQueryKey, sessionStore, signOut } from '@/shared/api';
import { holdAnswer, renderWithApi, startTestSession } from '@/shared/lib/testing';
import { resetAskDrafts } from '../model/ask-drafts';
import { AiPanel } from './ai-panel';
import { AskAi } from './ask-ai';

const SLUG = 'team';
const QUESTION = 'What did we decide?';
const TEXTS = [
  ['en', 'The AI assistant is switched off by the platform administrator.'],
  ['ru', 'ИИ-ассистент отключён администратором платформы.'],
] as const;

describe('AskAi while the assistant is switched off (UL-868)', () => {
  const calls: string[] = [];

  beforeEach(() => {
    window.sessionStorage.clear();
    resetAskDrafts();
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    // jsdom does not implement it.
    Element.prototype.scrollIntoView = () => undefined;
    sessionStore.setState({ accessToken: undefined });
    calls.length = 0;
    server.events.on('request:start', ({ request }) => {
      calls.push(request.method);
    });
  });

  afterEach(() => {
    server.events.removeAllListeners();
    vi.unstubAllGlobals();
  });

  it.each(TEXTS)('says why a question was refused and keeps it (%s)', async (locale, text) => {
    server.use(...aiRequestHandlers('disabled'));
    const user = userEvent.setup();
    renderWithApi(<AskAi workspaceSlug={SLUG} />, { locale });
    await user.type(screen.getByRole('textbox'), QUESTION);
    await user.keyboard('{Control>}{Enter}{/Control}');

    expect(await screen.findByRole('alert')).toHaveTextContent(text);
    expect(screen.getByRole('textbox')).toHaveValue(QUESTION);
    // Not sent again by itself, and nothing to follow.
    expect(calls).toEqual(['POST']);
  });

  it.each(TEXTS)('says why a question ended in the queue (%s)', async (locale, text) => {
    window.sessionStorage.setItem(`ai-panel:${SLUG}`, AI_REQUEST_MOCK_ID);
    server.use(
      http.get('*/api/ai/requests/:requestId', () =>
        HttpResponse.json({
          ...aiRequestMock('error'),
          error: { code: 'ai.disabled', message: errorMessage('ai.disabled') },
        }),
      ),
    );
    renderWithApi(<AskAi workspaceSlug={SLUG} />, { locale });

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent(text);
    });
  });
});

// The header button reads the workspace again, and leaves (UL-1029).
describe('AiPanel when a call is refused because the assistant is switched off', () => {
  /** The switch goes off after the first read of the workspace. */
  let reads: number;

  beforeEach(() => {
    window.sessionStorage.clear();
    resetAskDrafts();
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    Element.prototype.scrollIntoView = () => undefined;
    sessionStore.setState({ accessToken: undefined });
    reads = 0;
    server.use(
      http.get('*/api/workspaces/:slug', () => {
        reads += 1;
        return HttpResponse.json({ name: 'Team', aiEnabled: reads === 1 });
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const button = () => screen.queryByRole('button', { name: 'AI assistant' });
  const gone = () =>
    waitFor(() => {
      expect(button()).not.toBeInTheDocument();
    });
  async function open() {
    const user = userEvent.setup();
    const view = renderWithApi(<AiPanel workspaceSlug={SLUG} />);
    await user.click(await screen.findByRole('button', { name: 'AI assistant' }));
    return { user, ...view };
  }
  const ask = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.type(screen.getByRole('textbox'), QUESTION);
    await user.keyboard('{Control>}{Enter}{/Control}');
  };
  const refusal = (status: number, code: string) =>
    http.post('*/api/ai/requests', () =>
      HttpResponse.json({ statusCode: status, code, message: code }, { status }),
    );

  it('loses the button after a refused question, which stays in the open panel', async () => {
    server.use(...aiRequestHandlers('disabled'));
    const { user } = await open();
    await ask(user);
    await gone();
    expect(reads).toBe(2);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue(QUESTION);
    expect(screen.getByRole('alert')).toHaveTextContent(TEXTS[0][1]);
  });

  // The window is gone when the answer comes: only the callbacks of the mutation are left.
  it.each([
    ['a question', 1],
    ['"Catch me up"', 1],
    ['a question whose session has ended since', 0],
  ])('reads the workspace after a late refusal of %s: %i time', async (what, again) => {
    const held = holdAnswer(() =>
      HttpResponse.json({ statusCode: 503, code: 'ai.disabled', message: 'off' }, { status: 503 }),
    );
    server.use(http.post('*/api/ai/requests', held.handler));
    startTestSession();
    const { user, queryClient } = await open();
    if (what === '"Catch me up"') {
      act(() => {
        const channelId = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f';
        askCatchUp({ workspaceSlug: SLUG, channelId, afterSeq: '1', openedFrom: null });
      });
    } else {
      await ask(user);
    }
    await held.asked;
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    if (again === 0) {
      server.use(http.post('*/api/auth/logout', () => new HttpResponse(null, { status: 204 })));
      await act(() => signOut().catch(() => undefined));
      startTestSession();
    }
    // Counted by the call: a new session may read the workspace for reasons of its own.
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');

    held.answer();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual(
      again ? [[`/api/workspaces/${SLUG}`]] : [],
    );
    if (again) await gone();
  });

  it('reads the workspace once for a stored question that ended this way', async () => {
    window.sessionStorage.setItem(`ai-panel:${SLUG}`, AI_REQUEST_MOCK_ID);
    let asked = 0;
    server.use(
      http.get('*/api/ai/requests/:requestId', () => {
        asked += 1;
        return HttpResponse.json({
          ...aiRequestMock('error'),
          error: { code: 'ai.disabled', message: errorMessage('ai.disabled') },
        });
      }),
    );
    const { queryClient } = await open();
    await gone();
    await act(() =>
      queryClient.refetchQueries({ queryKey: getAiRequestGetQueryKey(AI_REQUEST_MOCK_ID) }),
    );
    expect(asked).toBeGreaterThan(1);
    expect(reads).toBe(2);
  });

  it('loses the button after a refused "Catch me up"', async () => {
    server.use(refusal(503, 'ai.disabled'));
    renderWithApi(<AiPanel workspaceSlug={SLUG} />);
    await screen.findByRole('button', { name: 'AI assistant' });
    act(() => {
      const channelId = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f';
      askCatchUp({ workspaceSlug: SLUG, channelId, afterSeq: '1', openedFrom: null });
    });
    await gone();
    expect(reads).toBe(2);
  });

  it('reads nothing again for another failure', async () => {
    server.use(refusal(503, 'server.unavailable'));
    const { user, queryClient } = await open();
    await ask(user);
    await screen.findByRole('alert');
    expect(queryClient.isFetching()).toBe(0);
    expect(reads).toBe(1);
  });
});
