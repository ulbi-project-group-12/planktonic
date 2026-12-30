import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { ApiError } from '@/shared/api';
import {
  AI_REQUEST_MOCK_ID,
  aiQuotaExhaustedMock,
  aiRequestHandlers,
  startApiMocks,
} from '@/shared/api-mocks';
import type { AiRequestMockScenario } from '@/shared/api-mocks';
import { addAnswerPiece, FOLLOWED_LIMITS } from '../model/answer-preview';
import { updateAskDraft } from '../model/ask-drafts';
import { startRateLimitWait } from '../model/rate-limit-wait';
import { clearStoredRequestId, storeRequestId } from '../model/stored-request';
import { AskAi } from './ask-ai';

const meta = {
  title: 'widgets/AskAi',
  component: AskAi,
  args: { workspaceSlug: 'alpha-team' },
  decorators: [
    (Story) => (
      <div className="w-[min(32rem,90vw)] text-body-s text-fg-secondary">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof AskAi>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The mocks answer about the story's own workspace, or a retry would be sent for another one. */
const mockApi = (scenario: AiRequestMockScenario, workspaceSlug: string) =>
  startApiMocks({
    workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
    handlers: aiRequestHandlers(scenario, workspaceSlug),
  });

/**
 * A story per state: mocks of one scenario, and the panel as it reopens on a stored question.
 * Every state has an id of its own, so no story shows another one's cached answer.
 */
function state(
  scenario: AiRequestMockScenario,
  requestId: string | null,
): Pick<Story, 'loaders' | 'args'> {
  const workspaceSlug = `story-${scenario}${requestId === null ? '-empty' : ''}`;
  return {
    args: { workspaceSlug },
    loaders: [
      async () => {
        await mockApi(scenario, workspaceSlug);
        if (requestId === null) clearStoredRequestId(workspaceSlug);
        else storeRequestId(workspaceSlug, requestId);
        return {};
      },
    ],
  };
}

const id = (suffix: string) => AI_REQUEST_MOCK_ID.slice(0, -suffix.length) + suffix;

export const Empty: Story = state('queued', null);
export const Queued: Story = state('queued', id('1'));
export const Running: Story = state('running', id('2'));
/** The answer being written; the text comes over the socket, which is not mocked. */
export const RunningWithPreview: Story = {
  args: { workspaceSlug: 'story-preview' },
  loaders: [
    async () => {
      await mockApi('running', 'story-preview');
      const requestId = id('5');
      storeRequestId('story-preview', requestId);
      const text = 'The launch moved to **Friday** [1]. The migration task is ';
      addAnswerPiece(requestId, { index: 0, text }, FOLLOWED_LIMITS);
      return {};
    },
  ],
};
export const Done: Story = state('done', id('3'));
/** An answer whose sources its author can no longer read. */
export const Hidden: Story = state('hidden', id('6'));
export const CatchUpDone: Story = state('catch-up', id('b1'));
export const CatchUpCapped: Story = state('catch-up-capped', id('b2'));
export const NothingMissed: Story = state('nothing-missed', id('b3'));
export const Failed: Story = state('error', id('4'));
/** A failure that asking again cannot cure: no "Retry". */
export const FailedForGood: Story = state('error-final', id('7'));
export const QueuedForMinutes: Story = state('queued-long', id('8'));

/** A failed question while the per-user limit lasts: "Retry" waits it out. */
export const FailedAndRateLimited: Story = {
  args: { workspaceSlug: 'story-retry-waits' },
  loaders: [
    async () => {
      await mockApi('error', 'story-retry-waits');
      storeRequestId('story-retry-waits', id('9'));
      updateAskDraft('story-retry-waits', { wait: startRateLimitWait(45_000) });
      return {};
    },
  ],
};

/** A catch-up the per-user limit refused before it became a request. */
export const CatchUpRefused: Story = {
  args: { workspaceSlug: 'story-catch-up-refused' },
  loaders: [
    async () => {
      await mockApi('queued', 'story-catch-up-refused');
      clearStoredRequestId('story-catch-up-refused');
      updateAskDraft('story-catch-up-refused', {
        catchUp: { channelId: AI_REQUEST_MOCK_ID, afterSeq: '120' },
        wait: startRateLimitWait(45_000),
      });
      return {};
    },
  ],
};

/** The form after a spent day: it says when the count starts over. */
export const QuotaExhausted: Story = {
  args: { workspaceSlug: 'story-quota' },
  loaders: [
    async () => {
      await mockApi('quota-exhausted', 'story-quota');
      clearStoredRequestId('story-quota');
      updateAskDraft('story-quota', {
        text: 'What did we decide about the launch?',
        error: new ApiError(429, aiQuotaExhaustedMock()),
      });
      return {};
    },
  ],
};

/** The form after the per-user limit refused the question, with `ms` left to wait. */
function rateLimited(name: string, ms: number): Pick<Story, 'loaders' | 'args'> {
  const workspaceSlug = `story-rate-limited-${name}`;
  return {
    args: { workspaceSlug },
    loaders: [
      async () => {
        await mockApi('queued', workspaceSlug);
        clearStoredRequestId(workspaceSlug);
        updateAskDraft(workspaceSlug, {
          text: 'What did we decide about the launch?',
          wait: startRateLimitWait(ms),
        });
        return {};
      },
    ],
  };
}

export const RateLimitedShort: Story = rateLimited('short', 45_000);
export const RateLimitedLong: Story = rateLimited('long', 7 * 24 * 60 * 60_000);
export const RateLimitedOver: Story = rateLimited('over', 0);
