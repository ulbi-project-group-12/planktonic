import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { http, HttpResponse } from 'msw';
import { fn } from 'storybook/test';
import type { StandupSummary } from '@app/contracts';
import {
  getStandupGenerateSummaryMockHandler,
  getStandupGetSummaryMockHandler,
  noStandupSummaryMock,
  standupSummaryMock,
  startApiMocks,
} from '@/shared/api-mocks';
import { StandupSummaryBlock } from './standup-summary';

const meta = {
  title: 'Pages/StandupSummary',
  component: StandupSummaryBlock,
  args: {
    workspaceSlug: 'alpha-team',
    projectKey: 'WEB',
    localDate: '2026-12-10',
    onGone: fn(),
    onSupportSession: fn(),
  },
  decorators: [
    (Story) => (
      <div className="w-[min(40rem,calc(100vw-2rem))] text-body-s">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof StandupSummaryBlock>;

export default meta;

type Story = StoryObj<typeof meta>;

const workerUrl = () => new URL('mockServiceWorker.js', window.location.href).href;

/** A story per state, each for a day of its own, so that no story shows another one's cache. */
function state(
  localDate: string,
  summary: StandupSummary | 'failed',
  pressed: StandupSummary = noStandupSummaryMock({ status: 'PENDING' }),
): Pick<Story, 'args' | 'loaders'> {
  return {
    args: { localDate },
    loaders: [
      async () => {
        await startApiMocks({
          workerUrl: workerUrl(),
          handlers: [
            summary === 'failed'
              ? http.get('*/standup/runs/:localDate/summary', () =>
                  HttpResponse.json(
                    { statusCode: 500, code: 'server.internal', message: 'Failed' },
                    { status: 500 },
                  ),
                )
              : getStandupGetSummaryMockHandler(summary),
            getStandupGenerateSummaryMockHandler(pressed),
          ],
        });
        return {};
      },
    ],
  };
}

export const NoSummaryYet: Story = state('2026-12-01', noStandupSummaryMock());

export const Preparing: Story = state(
  '2026-12-02',
  noStandupSummaryMock({ status: 'PENDING', canGenerate: false }),
);

export const Ready: Story = state('2026-12-03', standupSummaryMock());

export const ReadyOutOfDate: Story = state(
  '2026-12-04',
  standupSummaryMock({
    stale: true,
    coverage: { answers: 42, covered: 30 },
    sections: {
      progress: [{ text: 'Wolfeschlegelsteinhausenbergerdorff'.repeat(4), sources: [1, 2, 3] }],
      blockers: [],
      helpNeeded: [],
    },
  }),
);

export const PreparingAgain: Story = state(
  '2026-12-05',
  standupSummaryMock({ status: 'PENDING', canGenerate: false }),
);

export const Failed: Story = state(
  '2026-12-06',
  noStandupSummaryMock({ status: 'ERROR', error: 'ai.provider_timeout' }),
);

export const NotLoaded: Story = state('2026-12-07', 'failed');

/** For a reader who may not ask: no button, and its place is kept. */
export const ReadOnly: Story = state('2026-12-08', standupSummaryMock({ canGenerate: false }));

/** Press the button: the assistant has been switched off since, and the block says so. */
export const PressRefused: Story = {
  args: { localDate: '2026-12-09' },
  loaders: [
    async () => {
      let refused = false;
      await startApiMocks({
        workerUrl: workerUrl(),
        handlers: [
          getStandupGetSummaryMockHandler(() => noStandupSummaryMock({ canGenerate: !refused })),
          http.post('*/standup/runs/:localDate/summary', () => {
            refused = true;
            return HttpResponse.json(
              { statusCode: 503, code: 'ai.disabled', message: 'Switched off' },
              { status: 503 },
            );
          }),
        ],
      });
      return {};
    },
  ],
};

/** Press the button: the limit is reached, and the block says so below the summary it keeps. */
export const PressRefusedUnderSummary: Story = {
  args: { localDate: '2026-12-11' },
  loaders: [
    async () => {
      await startApiMocks({
        workerUrl: workerUrl(),
        handlers: [
          getStandupGetSummaryMockHandler(standupSummaryMock()),
          http.post('*/standup/runs/:localDate/summary', () =>
            HttpResponse.json(
              {
                statusCode: 429,
                code: 'request.rate_limited',
                message: 'Too many requests',
                retryAfterMs: 90_000,
              },
              { status: 429 },
            ),
          ),
        ],
      });
      return {};
    },
  ],
};
