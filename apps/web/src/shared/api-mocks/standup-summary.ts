import type { StandupSummary } from '@app/contracts';

const MESSAGE = '019a8f00-0000-7000-8000-00000000060';

/** A ready summary of a standup day with one source of each state. */
export function standupSummaryMock(overrides: Partial<StandupSummary> = {}): StandupSummary {
  return {
    status: 'READY',
    sections: {
      progress: [
        { text: 'The search index is rebuilt and the results page is out.', sources: [1] },
        { text: 'The release checklist is ready for review.', sources: [1, 2] },
      ],
      blockers: [{ text: 'Staging has no test mailbox, so sign-up is not checked.', sources: [2] }],
      helpNeeded: [{ text: 'Somebody to review the migration before Friday.', sources: [3] }],
    },
    citations: [
      {
        n: 1,
        sourceType: 'STANDUP_ANSWER',
        sourceId: `${MESSAGE}1`,
        state: 'AVAILABLE',
        text: 'Rebuilt the search index, shipped the results page. The checklist is in review.',
        url: '/workspaces/alpha-team/channels/019a8f00-0000-7000-8000-000000000101?thread=019a8f00-0000-7000-8000-000000000401&message=019a8f00-0000-7000-8000-000000000601',
      },
      { n: 2, sourceType: 'STANDUP_ANSWER', state: 'NO_ACCESS' },
      { n: 3, sourceType: 'STANDUP_ANSWER', state: 'DELETED' },
    ] as StandupSummary['citations'],
    coverage: { answers: 3, covered: 3 },
    stale: false,
    generatedAt: '2026-12-10T09:00:00.000Z',
    error: null,
    canGenerate: true,
    ...overrides,
  };
}

/** A day without a summary; `canGenerate: false` is also what a closed channel reads as. */
export function noStandupSummaryMock(overrides: Partial<StandupSummary> = {}): StandupSummary {
  return standupSummaryMock({
    status: 'NONE',
    sections: null,
    citations: [],
    coverage: null,
    generatedAt: null,
    ...overrides,
  });
}
