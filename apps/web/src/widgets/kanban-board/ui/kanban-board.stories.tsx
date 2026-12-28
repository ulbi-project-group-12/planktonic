import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { delay, HttpResponse, http } from 'msw';
import type { BoardResponse, MoveTaskRequest } from '@app/contracts';
import { useBoard } from '@/entities/task';
import { startApiMocks } from '@/shared/api-mocks';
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
    position: `a${String(number)}`,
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

function LiveBoard({ workspaceSlug, projectKey }: { workspaceSlug: string; projectKey: string }) {
  const { data } = useBoard(workspaceSlug, projectKey);
  return data ? (
    <KanbanBoard board={data} workspaceSlug={workspaceSlug} projectKey={projectKey} />
  ) : null;
}

/**
 * Drag the cards: the server takes 2 seconds, moves WEB-4, fails on WEB-7 and answers that
 * somebody else has changed WEB-2.
 */
export const SlowServer: Story = {
  render: ({ workspaceSlug, projectKey }) => (
    <LiveBoard workspaceSlug={workspaceSlug} projectKey={projectKey} />
  ),
  loaders: [
    async () => {
      let current = meta.args.board;
      const refuse = (status: number, code: string) =>
        HttpResponse.json({ statusCode: status, code, message: code, error: code }, { status });
      await startApiMocks({
        workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
        handlers: [
          http.get('*/api/workspaces/:slug/projects/:key/board', () => HttpResponse.json(current)),
          http.post<{ taskKey: string }, MoveTaskRequest>(
            '*/api/workspaces/:slug/projects/:key/tasks/:taskKey/move',
            async ({ params, request }) => {
              const { toColumnId, beforeId, version } = await request.json();
              await delay(2000);
              if (params.taskKey === 'WEB-7') return refuse(503, 'server.unavailable');
              const cards = current.columns.flatMap(({ tasks }) => tasks);
              const card = cards.find(({ key }) => key === params.taskKey);
              if (!card || params.taskKey === 'WEB-2') return refuse(409, 'task.version_conflict');
              const before = cards.find(({ id }) => id === beforeId);
              const position = before ? `${before.position}V` : 'Zz';
              const moved = { ...card, position, version: version + 1 };
              current = {
                columns: current.columns.map((column) => {
                  const tasks = column.tasks.filter(({ id }) => id !== card.id);
                  if (column.id !== toColumnId) return { ...column, tasks };
                  const slot = tasks.findIndex(({ id }) => id === beforeId) + 1;
                  return { ...column, tasks: tasks.toSpliced(slot, 0, moved) };
                }),
              };
              return HttpResponse.json({ ...moved, column: { id: toColumnId } });
            },
          ),
        ],
      });
      return {};
    },
  ],
};
