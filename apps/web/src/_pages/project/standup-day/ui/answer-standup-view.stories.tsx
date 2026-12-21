import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { fn } from 'storybook/test';
import { AnswerStandupView } from './answer-standup-view';

const questions = [
  { id: 'done', text: 'What did you do yesterday?' },
  { id: 'next', text: 'What will you do today?' },
  { id: 'blocked', text: 'Is anything blocking you?' },
];

const answer = {
  done: 'Closed WEB-12: https://github.com/example/repo/pull/34',
  next: 'Review and the search index',
};

const meta = {
  component: AnswerStandupView,
  args: { questions, texts: {}, onChange: fn(), onSubmit: fn(() => undefined) },
  decorators: [
    (Story) => (
      <div className="w-full max-w-2xl">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof AnswerStandupView>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Empty: Story = {};

export const Sending: Story = { args: { texts: answer, sending: true } };

export const Saved: Story = { args: { texts: answer, hasAnswer: true } };

export const UnsentChanges: Story = {
  args: { texts: answer, hasAnswer: true, onDiscard: fn() },
};

export const NothingFilled: Story = { args: { error: 'Answer at least one question.' } };

export const SendFailed: Story = {
  args: { texts: answer, error: 'Cannot reach the server. Check your connection and try again.' },
};

export const TooLong: Story = { args: { texts: answer, tooLongIds: ['next'] } };

export const EditedInThread: Story = {
  args: { texts: answer, hasAnswer: true, editedInThread: true },
};

export const ChangedElsewhere: Story = {
  args: {
    texts: answer,
    hasAnswer: true,
    conflict: { saved: { done: 'Closed WEB-13' }, onUseSaved: fn(), onKeepMine: fn() },
  },
};

export const EditedInThreadUnderDraft: Story = {
  args: {
    texts: answer,
    hasAnswer: true,
    editedInThread: true,
    conflict: { saved: { done: 'Closed WEB-12' }, onUseSaved: fn(), onKeepMine: fn() },
  },
};

export const DeletedElsewhere: Story = {
  args: { texts: answer, conflict: { saved: null, onUseSaved: fn(), onKeepMine: fn() } },
};

export const ClosedWithUnsentText: Story = {
  args: { texts: answer, closed: true, onDiscard: fn() },
};
