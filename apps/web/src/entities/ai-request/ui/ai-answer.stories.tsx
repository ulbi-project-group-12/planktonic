import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import type { AiCitation } from '@app/contracts';
import { aiRequestMock } from '@/shared/api-mocks';
import { AiAnswer } from './ai-answer';

const id = (n: number) => `019a8f00-0000-7000-8000-00000000030${String(n)}`;

const available = (n: number, sourceType: AiCitation['sourceType'], text: string): AiCitation => ({
  n,
  sourceType,
  sourceId: id(n),
  state: 'AVAILABLE',
  url: `/workspaces/alpha-team/channels/${id(0)}?message=${id(n)}`,
  text,
});

const meta = {
  title: 'entities/AiAnswer',
  component: AiAnswer,
  decorators: [
    (Story) => (
      <div className="w-[min(32rem,90vw)] text-body-s text-fg-primary">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof AiAnswer>;

export default meta;
type Story = StoryObj<typeof meta>;

/** One source per state, and a text with a link and a picture that lead nowhere. */
export const EveryState: Story = {
  args: { result: aiRequestMock('done').result ?? { text: '', citations: [] } },
};

export const EveryType: Story = {
  args: {
    result: {
      text: [
        'The launch moved to **Friday** [1][2].',
        '',
        '- The migration waits for a review [3]',
        '- `items[1]` in code is no source, and [7] is not in the list',
        '',
        '| Who | What |',
        '| --- | ---: |',
        '| Ann | tests [4] |',
      ].join('\n'),
      citations: [
        available(1, 'MESSAGE', 'We move the launch to Friday.'),
        available(2, 'DECISION', 'Launch on Friday. '.repeat(12)),
        available(3, 'TASK', 'Review the migration'),
        available(4, 'STANDUP_ANSWER', ''),
      ],
    },
  },
};

export const WithoutSources: Story = {
  args: { result: { text: 'There is not enough data for an answer.', citations: [] } },
};
