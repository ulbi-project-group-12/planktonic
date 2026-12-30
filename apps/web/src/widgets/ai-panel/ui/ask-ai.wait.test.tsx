import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { errorMessage } from '@app/contracts';
import { AI_REQUEST_MOCK_ID, aiQuotaExhaustedMock, aiRequestMock } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { sessionStore, type AiRequest } from '@/shared/api';
import type { Locale } from '@/shared/i18n';
import { renderWithApi } from '@/shared/lib/testing';
import { resetAskDrafts } from '../model/ask-drafts';
import { storeRequestId } from '../model/stored-request';
import { AskAi } from './ask-ai';

const SLUG = 'team';

const render = (timeZone = 'UTC', locale: Locale = 'en') =>
  renderWithApi(
    // Takes the texts and formats of the outer provider; only the zone is the reader's own.
    <NextIntlClientProvider locale={locale} timeZone={timeZone}>
      <AskAi workspaceSlug={SLUG} />
    </NextIntlClientProvider>,
    { locale },
  );

async function refused(body: object, timeZone?: string, locale?: Locale) {
  server.use(http.post('*/api/ai/requests', () => HttpResponse.json(body, { status: 429 })));
  render(timeZone, locale);
  const user = userEvent.setup();
  await user.type(screen.getByRole('textbox'), 'Why?{Control>}{Enter}{/Control}');
  return screen.findByRole('alert');
}

describe('AskAi: when to ask again, and how long the queue is', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    resetAskDrafts();
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    Element.prototype.scrollIntoView = () => undefined;
    sessionStore.setState({ accessToken: undefined });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe('a spent day', () => {
    // 10:00 UTC on the 9th; the reset is at midnight UTC.
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-09T10:00:00.000Z'));
    });

    // Also sent for a long pause of the provider, so it speaks of no day.
    it('names the time of the shared limit', async () => {
      const alert = await refused(aiQuotaExhaustedMock(), 'America/Chicago');
      expect(alert.textContent).toBe(
        'The AI limit is reached for now. You can try again after 6:00 PM.',
      );
    });

    it.each([
      ['ai.token_budget_exhausted', 'Your AI budget for today is spent.'],
      ['ai.workspace_token_budget_exhausted', 'This workspace’s AI budget for today is spent.'],
      ['ai.daily_requests_exhausted', 'You have reached your limit of AI requests for today.'],
      [
        'ai.workspace_daily_requests_exhausted',
        'This workspace has reached its limit of AI requests for today.',
      ],
    ] as const)('names the reset time for %s', async (code, text) => {
      const alert = await refused(
        { ...aiQuotaExhaustedMock(), code, message: errorMessage(code) },
        'America/Chicago',
      );
      // 6 PM on the same day in Chicago: no date.
      expect(alert.textContent).toBe(`${text} The daily count starts over at 6:00 PM.`);
      expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
      expect(screen.getByRole('textbox')).toHaveValue('Why?');
    });

    it('names the date when the reset is tomorrow for the reader', async () => {
      const alert = await refused(aiQuotaExhaustedMock(), 'Asia/Tokyo');
      expect(alert).toHaveTextContent('try again after Dec 10, 2026, 9:00 AM.');
    });

    it('rounds the time up to the next minute', async () => {
      const body = { ...aiQuotaExhaustedMock(), resetAt: '2026-12-09T23:59:00.500Z' };
      const alert = await refused(body, 'America/Chicago');
      expect(alert).toHaveTextContent('try again after 6:00 PM.');
    });

    it.each([
      ['America/Chicago', '18:00'],
      ['Asia/Tokyo', '10 дек. 2026 г., 9:00'],
    ])('speaks Russian in %s', async (timeZone, time) => {
      const alert = await refused(aiQuotaExhaustedMock(), timeZone, 'ru');
      expect(alert).toHaveTextContent(`Лимит ИИ пока исчерпан. Попробуйте снова после ${time}.`);
    });

    // Chicago is at UTC-6: the refusal at 17:00, the reset at 18:00, midnight at 06:00 UTC.
    it.each([
      ['a minute passes', () => vi.advanceTimersByTime(60_000)],
      [
        'the tab comes back after a sleep',
        () => document.dispatchEvent(new Event('visibilitychange')),
      ],
    ])('names the date once midnight has passed and %s', async (_name, pass) => {
      vi.useFakeTimers({
        toFake: ['Date', 'setInterval', 'clearInterval'],
        shouldAdvanceTime: false,
      });
      vi.setSystemTime(new Date('2026-12-09T23:00:00.000Z'));
      const alert = await refused(aiQuotaExhaustedMock(), 'America/Chicago');
      expect(alert).toHaveTextContent('after 6:00 PM.');
      vi.setSystemTime(new Date('2026-12-10T06:00:00.000Z'));
      act(() => {
        pass();
      });
      expect(alert).toHaveTextContent('after Dec 9, 2026, 6:00 PM.');
    });

    it('stops looking at the clock once the panel is gone', async () => {
      vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
      server.use(
        http.post('*/api/ai/requests', () =>
          HttpResponse.json(aiQuotaExhaustedMock(), { status: 429 }),
        ),
      );
      const added = vi.spyOn(document, 'addEventListener');
      const removed = vi.spyOn(document, 'removeEventListener');
      const listeners = (calls: unknown[][]) =>
        calls.filter(([event]) => event === 'visibilitychange').map(([, listener]) => listener);
      const view = render();
      added.mockClear();
      removed.mockClear();
      await userEvent.type(screen.getByRole('textbox'), 'Why?{Control>}{Enter}{/Control}');
      await screen.findByRole('alert');
      expect(vi.getTimerCount()).toBe(1);
      const ticking = listeners(added.mock.calls);
      expect(ticking).toHaveLength(1);
      expect(listeners(removed.mock.calls)).toEqual([]);
      view.unmount();
      expect(vi.getTimerCount()).toBe(0);
      expect(listeners(removed.mock.calls)).toContain(ticking[0]);
      added.mockRestore();
      removed.mockRestore();
    });

    it.each([undefined, 'soon'])('keeps the plain text when resetAt is %s', async (resetAt) => {
      const alert = await refused({ ...aiQuotaExhaustedMock(), resetAt });
      expect(alert.textContent).toBe('The AI limit for today is reached.');
    });
  });

  describe('the queue', () => {
    const open = (change: Partial<AiRequest>) => {
      server.use(
        http.get('*/api/ai/requests/:requestId', () =>
          HttpResponse.json({ ...aiRequestMock('queued'), ...change }),
        ),
      );
      storeRequestId(SLUG, AI_REQUEST_MOCK_ID);
      render();
      return screen.findByText(
        change.status === 'RUNNING' ? 'Preparing the answer' : /in line|queue:/,
      );
    };

    it.each([
      [0, 'less than a minute'],
      [59_999, 'less than a minute'],
      [60_000, 'about 1 minute'],
      [60_001, 'about 2 minutes'],
      [3_600_000, 'about 60 minutes'],
      [3_600_001, 'about 2 hours'],
    ])('says the wait of %i ms', async (etaMs, text) => {
      await open({ etaMs });
      const line = screen.getByText(`Estimated wait: ${text}`);
      expect(line).not.toHaveClass('invisible');
      expect(screen.getByRole('status')).not.toContainElement(line);
    });

    it('keeps the line, hidden, while there is no estimate', async () => {
      await open({ etaMs: undefined });
      const line = screen.getByRole('status').nextElementSibling;
      expect(line).toHaveClass('invisible');
      expect(line).toHaveAttribute('aria-hidden', 'true');
      expect(screen.queryByText(/Estimated wait/)).not.toBeInTheDocument();
    });

    it('has no line once the answer is being prepared', async () => {
      await open({ status: 'RUNNING', etaMs: 8000 });
      expect(screen.queryByText(/Estimated wait/)).not.toBeInTheDocument();
      expect(screen.getByRole('status').nextElementSibling).not.toHaveClass('invisible');
    });
  });
});
