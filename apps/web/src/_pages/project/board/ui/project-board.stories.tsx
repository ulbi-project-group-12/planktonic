import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { delay, HttpResponse, http } from 'msw';
import type { BoardResponse, BoardTask } from '@app/contracts';
import { startApiMocks } from '@/shared/api-mocks';
import { ProjectBoard } from './project-board';

const ann = { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec3', name: 'Ann Lee' };
const HOUR = 3_600_000;

function task(number: number, title: string, extra: Partial<BoardTask> = {}): BoardTask {
  return {
    id: `0198e99f-5b4d-7b3f-b58f-0e675c876e${String(number).padStart(2, '0')}`,
    key: `WEB-${String(number)}`,
    number,
    title,
    position: `a${String(number)}`,
    priority: 'MEDIUM',
    assignee: null,
    dueAt: null,
    blockedReason: null,
    version: 1,
    ...extra,
  };
}

const columns = [
  { name: 'To do', category: 'TODO' },
  { name: 'In progress', category: 'IN_PROGRESS' },
  { name: 'Review', category: 'REVIEW' },
  { name: 'Done', category: 'DONE' },
] as const;

function board(): BoardResponse {
  const tasks = [
    [
      task(4, 'Design the board page', { assignee: ann }),
      task(7, 'Write the release notes', {
        priority: 'LOW',
        dueAt: new Date(Date.now() - 24 * HOUR).toISOString(),
      }),
    ],
    [
      task(2, 'Add positions to columns and tasks', {
        priority: 'URGENT',
        assignee: ann,
        dueAt: new Date(Date.now() + 24 * HOUR).toISOString(),
      }),
    ],
    [],
    [task(1, 'Create the project', { priority: 'HIGH' })],
  ];
  return {
    columns: columns.map((column, index) => ({
      id: `0198e99f-5b4d-7b3f-b58f-0e675c876ea${String(index)}`,
      ...column,
      position: `a${String(index)}`,
      tasks: tasks[index] ?? [],
    })),
  };
}

/**
 * The address the page is opened with. Storybook's stand-in for the router does not hear a later
 * change of the address, so a choice made in a story does not filter it: that is the app's router.
 */
const at = (query: Record<string, string>) => ({
  nextjs: {
    appDirectory: true,
    navigation: { pathname: '/workspaces/alpha-team/projects/WEB/board', query },
  },
});

const meta = {
  title: 'pages/ProjectBoard',
  component: ProjectBoard,
  parameters: { layout: 'fullscreen', ...at({}) },
  args: { workspaceSlug: 'alpha-team', projectKey: 'WEB' },
  loaders: [
    async ({ parameters }) => {
      await startApiMocks({
        workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
        handlers: [
          http.get('*/api/workspaces/:slug/projects/:key/board', async () => {
            if (parameters.neverAnswers) await delay('infinite');
            return HttpResponse.json(board());
          }),
          http.get('*/api/workspaces/:slug/projects/:key/assignees', () =>
            parameters.noMembers
              ? HttpResponse.json(
                  { statusCode: 500, code: 'server.internal', message: 'No', error: 'No' },
                  { status: 500 },
                )
              : HttpResponse.json([ann]),
          ),
        ],
      });
      return {};
    },
  ],
} satisfies Meta<typeof ProjectBoard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const NoFilters: Story = {};

export const MembersFailed: Story = { parameters: { noMembers: true } };

export const Loading: Story = { parameters: { neverAnswers: true } };

export const Filtered: Story = {
  parameters: at({ assignee: ann.id, priority: 'HIGH,URGENT', due: 'week' }),
};

/** A link with somebody who has left the project: nothing matches, and the filter says why. */
export const NothingMatches: Story = {
  parameters: at({ assignee: '0198e99f-5b4d-7b3f-b58f-0e675c876ec9' }),
};
