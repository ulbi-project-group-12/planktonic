import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { StandupParticipants } from './standup-participants';

function people(from: number, names: readonly string[]) {
  return names.map((name, index) => ({
    id: `019a8f00-0000-7000-8000-${String(from + index).padStart(12, '0')}`,
    name,
  }));
}

const answered = people(1, ['Ada', 'Maria', 'Grace', 'Linus', 'Ken']);
const pending = people(11, ['Barbara', 'Dennis', 'Margaret']);

const meta = {
  component: StandupParticipants,
  args: { answered, pending },
  decorators: [
    (Story) => (
      <div className="w-full max-w-2xl">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof StandupParticipants>;

export default meta;

type Story = StoryObj<typeof meta>;

export const SomeAnswered: Story = {};

export const NobodyAnswered: Story = { args: { answered: [], pending } };

export const EverybodyAnswered: Story = { args: { answered, pending: [] } };

/** More than eight people: the lists start closed. */
export const LargeProject: Story = {
  args: {
    answered,
    pending: people(
      11,
      Array.from({ length: 12 }, (_, index) => `Member ${String(index + 1)}`),
    ),
  },
};

export const LongName: Story = {
  args: {
    answered: people(1, ['Wolfeschlegelsteinhausenbergerdorff'.repeat(3)]),
    pending: people(11, [
      'Pablo Diego José Francisco de Paula Juan Nepomuceno María de los Remedios',
    ]),
  },
};
