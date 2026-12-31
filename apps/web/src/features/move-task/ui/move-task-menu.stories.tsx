import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { fn, userEvent, within } from 'storybook/test';
import type { BoardResponse } from '@app/contracts';
import { TaskBoardCard } from '@/entities/task';
import { MoveTaskMenu } from './move-task-menu';

const card = {
  id: '0198e99f-5b4d-7b3f-b58f-0e675c876e01',
  key: 'WEB-1',
  number: 1,
  title: 'Design the board page',
  position: 'a1',
  priority: 'MEDIUM' as const,
  assignee: null,
  dueAt: null,
  blockedReason: null,
  version: 1,
};

/** Twenty columns: the list scrolls inside the menu. */
const board: BoardResponse = {
  columns: Array.from({ length: 20 }, (_, index) => ({
    id: `0198e99f-5b4d-7b3f-b58f-0e675c876f${String(index).padStart(2, '0')}`,
    name:
      index === 1 ? 'A column with a very long name that does not fit' : `Stage ${String(index)}`,
    category: 'IN_PROGRESS' as const,
    position: `a${String(index)}`,
    tasks: index === 0 ? [card] : [],
  })),
};

const meta = {
  title: 'features/MoveTaskMenu',
  component: MoveTaskMenu,
  parameters: { layout: 'padded' },
  args: { board, task: card, onMove: fn() },
  // As on the board: the menu lies over the corner of its card.
  render: (args) => (
    <div className="group/card relative w-66">
      <TaskBoardCard
        task={args.task}
        columnCategory="IN_PROGRESS"
        workspaceSlug="alpha-team"
        projectKey="WEB"
      />
      <MoveTaskMenu {...args} />
    </div>
  ),
} satisfies Meta<typeof MoveTaskMenu>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Closed: Story = {};

export const Open: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button'));
  },
};
