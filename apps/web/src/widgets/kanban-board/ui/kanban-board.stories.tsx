import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import type { BoardResponse } from '@app/contracts';
import { KanbanBoard } from './kanban-board';

const base = [
  { name: 'To do', category: 'TODO' },
  { name: 'In progress', category: 'IN_PROGRESS' },
  { name: 'Review', category: 'REVIEW' },
  { name: 'Done', category: 'DONE' },
] as const;

function task(
  number: number,
  title: string,
  extra: Partial<BoardResponse['columns'][number]['tasks'][number]> = {},
) {
  return {
    id: `0198e99f-5b4d-7b3f-b58f-0e675c876e${String(number).padStart(2, '0')}`,
    key: `WEB-${String(number)}`,
    number,
    title,
    position: 'a0',
    priority: 'MEDIUM' as const,
    assignee: null,
    dueAt: null,
    blockedReason: null,
    version: 1,
    ...extra,
  };
}

function board(tasks: BoardResponse['columns'][number]['tasks'][]): BoardResponse {
  return {
    columns: base.map((column, index) => ({
      id: `0198e99f-5b4d-7b3f-b58f-0e675c876ea${String(index)}`,
      ...column,
      position: `a${String(index)}`,
      tasks: tasks[index] ?? [],
    })),
  };
}

const meta = {
  title: 'widgets/KanbanBoard',
  component: KanbanBoard,
  parameters: { layout: 'padded' },
  args: {
    workspaceSlug: 'alpha-team',
    projectKey: 'WEB',
    board: board([
      [
        task(4, 'Design the board page'),
        task(7, 'A_title_that_is_one_very_long_word_without_spaces_to_check_wrapping', {
          priority: 'LOW',
        }),
      ],
      [
        task(2, 'Add positions to columns and tasks', {
          priority: 'URGENT',
          assignee: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec3', name: 'Ann Lee' },
        }),
      ],
      [],
      [task(1, 'Create the project', { priority: 'HIGH' })],
    ]),
  },
} satisfies Meta<typeof KanbanBoard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const WithTasks: Story = {};

export const Empty: Story = { args: { board: board([]) } };

/** A card picked up and held over «In progress»: the column is highlighted. */
export const DraggingOver: Story = {
  play: ({ canvasElement }) => {
    const [card] = canvasElement.querySelectorAll('a');
    const column = canvasElement.querySelectorAll('section')[1];
    const dataTransfer = new DataTransfer();
    for (const [target, type] of [
      [card, 'dragstart'],
      [column, 'dragenter'],
      [column, 'dragover'],
    ] as const) {
      target?.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
    }
  },
};
