import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import type { BoardTask } from '@app/contracts';
import { TaskBoardCard } from './task-board-card';

function task(extra: Partial<BoardTask> = {}): BoardTask {
  return {
    id: '0198e99f-5b4d-7b3f-b58f-0e675c876e42',
    key: 'WEB-42',
    number: 42,
    title: 'Show the deadline on the board card',
    position: 'a0',
    priority: 'MEDIUM',
    assignee: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec3', name: 'Ann Lee' },
    dueAt: null,
    blockedReason: null,
    version: 1,
    ...extra,
  };
}

const meta = {
  title: 'entities/task/TaskBoardCard',
  component: TaskBoardCard,
  parameters: { layout: 'padded' },
  args: {
    task: task(),
    columnCategory: 'IN_PROGRESS',
    workspaceSlug: 'alpha-team',
    projectKey: 'WEB',
  },
  decorators: [
    (Story) => (
      <div className="w-72">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof TaskBoardCard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Ordinary: Story = {};

export const WithoutAssignee: Story = {
  args: { task: task({ assignee: null }) },
};

export const Overdue: Story = {
  args: {
    task: task({ dueAt: '2026-12-01T12:00:00.000Z', priority: 'HIGH' }),
  },
};

export const LongTitle: Story = {
  args: {
    task: task({
      title:
        'A_title_that_is_one_very_long_word_without_spaces_to_check_wrapping_on_the_card_and_it_keeps_going',
    }),
  },
};

/** UL-304: the mark is an icon and a word; the reason is in the tooltip and for screen readers. */
export const Blocked: Story = {
  args: { task: task({ blockedReason: 'Waiting for the API from the backend' }) },
};

/** A move of the card waits for the server (UL-296). */
export const Moving: Story = {
  args: { 'aria-busy': true },
};
