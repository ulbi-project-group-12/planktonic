import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { errorMessage } from '@app/contracts';
import { AI_REQUEST_MOCK_ID, aiRequestHandlers, aiRequestMock } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { sessionStore } from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
import { resetAskDrafts } from '../model/ask-drafts';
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
