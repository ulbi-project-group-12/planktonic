import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { HttpResponse, http } from 'msw';
import type { DecisionResponse } from '@app/contracts';
import { startApiMocks } from '@/shared/api-mocks';
import { ProjectDecisions } from './project-decisions';

const meta = {
  title: 'Pages/Project/Decisions',
  component: ProjectDecisions,
  parameters: { layout: 'fullscreen' },
  args: { workspaceSlug: 'team', projectKey: 'WEB' },
} satisfies Meta<typeof ProjectDecisions>;

export default meta;
type Story = StoryObj<typeof meta>;

const withDecisions = (decisions: DecisionResponse[]): NonNullable<Story['loaders']> => [
  async () => {
    await startApiMocks({
      workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
      handlers: [
        http.get('*/api/workspaces/:slug/projects/:key/decisions', () =>
          HttpResponse.json(decisions),
        ),
      ],
    });
    return {};
  },
];

const link = ({ id, title }: DecisionResponse) => ({ id, title });
const replace = (older: DecisionResponse, newer: DecisionResponse, reason: string) => {
  newer.supersedes = link(older);
  newer.supersedeReason = reason;
  older.supersededBy = link(newer);
  older.status = 'SUPERSEDED';
};

function decision(n: number, title: string, body: string): DecisionResponse {
  return {
    id: `0198e99f-5b4d-7b3f-b58f-0e675c876e0${String(n)}`,
    projectKey: 'WEB',
    title,
    body,
    status: 'ACCEPTED',
    author: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876eff', name: 'Ann' },
    createdAt: `2026-12-1${String(n)}T09:00:00.000Z`,
    sourceMessage: null,
    sourceThread: null,
    supersedes: null,
    supersedeReason: null,
    supersededBy: null,
  };
}

function chainOfThree() {
  const first = {
    ...decision(1, 'Use MySQL', 'The hosting offers it.'),
    sourceMessage: {
      messageId: '0198e99f-5b4d-7b3f-b58f-0e675c876ea1',
      channelId: '0198e99f-5b4d-7b3f-b58f-0e675c876ea2',
      deleted: false,
      channelReadable: true,
    },
  };
  const second = decision(2, 'Use MongoDB', 'The data has no fixed shape yet.');
  const third = decision(3, 'Use PostgreSQL', 'Transactions and JSON; the team knows it.');
  replace(first, second, 'The schema changes every week.');
  replace(second, third, 'We need transactions after all.');
  return [
    decision(4, 'Release on Tuesdays', 'Nobody fixes things on a Friday.'),
    third,
    second,
    first,
  ];
}

/** Two current decisions; the second one has replaced two earlier ones. */
export const ChainOfThree: Story = { loaders: withDecisions(chainOfThree()) };

export const ChainOfThreeRussian: Story = { ...ChainOfThree, globals: { locale: 'ru' } };

/** The discussion is in a channel the reader is not in: a text instead of the link. */
export const HiddenSource: Story = {
  loaders: withDecisions([
    {
      ...decision(1, 'Use PostgreSQL', 'Transactions and JSON; the team knows it.'),
      sourceMessage: { messageId: null, channelId: null, deleted: false, channelReadable: false },
    },
  ]),
};

const CHANNEL = '0198e99f-5b4d-7b3f-b58f-0e675c876ea2';
const ROOT = '0198e99f-5b4d-7b3f-b58f-0e675c876ea1';

/** Every state of the two kinds of source: a message and a whole thread (UL-378). */
export const Sources: Story = {
  loaders: withDecisions(
    [
      { channelId: CHANNEL, deleted: false, channelReadable: true },
      { channelId: CHANNEL, deleted: true, channelReadable: true },
      { channelId: null, deleted: false, channelReadable: false },
    ].flatMap((place, index): DecisionResponse[] => {
      const id = place.channelReadable ? ROOT : null;
      const text = 'Transactions and JSON; the team knows it.';
      return [
        {
          ...decision(index + 1, 'Saved from a message', text),
          sourceMessage: { messageId: id, ...place },
        },
        {
          ...decision(index + 4, 'Saved from a thread', text),
          sourceThread: { rootId: id, ...place },
        },
      ];
    }),
  ),
};

export const SourcesRussian: Story = { ...Sources, globals: { locale: 'ru' } };

function longTexts() {
  const older = decision(1, 'PostgreSQL'.repeat(12), 'why '.repeat(400));
  const newer = decision(2, 'A rather long decision title, '.repeat(4).trim(), 'why '.repeat(400));
  replace(older, newer, `${'reason'.repeat(40)} ${'and another reason '.repeat(35)}`);
  return [newer, older];
}

/** Texts near their limits, one of them without a single space. */
export const LongTexts: Story = { loaders: withDecisions(longTexts()) };
