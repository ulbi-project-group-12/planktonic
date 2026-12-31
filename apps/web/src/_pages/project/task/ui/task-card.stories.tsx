import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { HttpResponse, http } from 'msw';
import type { TaskResponse } from '@app/contracts';
import { startApiMocks } from '@/shared/api-mocks';
import { TaskCard } from './task-card';

const AUTHOR = { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2', name: 'Мария Соколова' };
const ASSIGNEE = { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec3', name: 'Ann Lee' };
const column = {
  id: '0198e99f-5b4d-7b3f-b58f-0e675c876ea2',
  name: 'In progress',
  category: 'IN_PROGRESS',
} as const;

const task: TaskResponse = {
  id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
  key: 'WEB-12',
  number: 12,
  title: 'Add the launch checklist to the onboarding page',
  description: 'The checklist goes under the welcome text.\nКаждый пункт отмечается отдельно.',
  status: 'IN_PROGRESS',
  column,
  author: AUTHOR,
  assignee: ASSIGNEE,
  version: 1,
  createdAt: '2026-11-30T14:05:00.000Z',
  priority: 'HIGH',
  dueAt: '2026-12-15T12:00:00.000Z',
  blockedReason: null,
  sourceMessage: null,
  checklist: [
    {
      id: '0198e99f-5b4d-7b3f-b58f-0e675c876ed1',
      text: 'Write the text',
      done: true,
      position: 'a0',
    },
    {
      id: '0198e99f-5b4d-7b3f-b58f-0e675c876ed2',
      text: 'Add the links',
      done: false,
      position: 'a1',
    },
  ],
  files: [],
};

const meta = {
  title: 'pages/TaskCard',
  component: TaskCard,
  args: { task, workspaceSlug: 'alpha-team', projectKey: 'WEB' },
  parameters: {
    layout: 'fullscreen',
    nextjs: { appDirectory: true },
  },
  decorators: [
    (Story) => (
      // The page's own column, so a narrow screen shows what the reader gets (UL-1104).
      <div className="mx-auto w-full max-w-3xl px-[clamp(1rem,100vw-18rem,2rem)] py-8">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof TaskCard>;

export default meta;
type Story = StoryObj<typeof meta>;

const loaders: NonNullable<Story['loaders']> = [
  async () => {
    await startApiMocks({
      workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
      handlers: [
        http.get('*/api/workspaces/alpha-team/projects/WEB/columns', () =>
          HttpResponse.json([column]),
        ),
        http.get('*/api/workspaces/alpha-team/projects/WEB/assignees', () =>
          HttpResponse.json([ASSIGNEE, AUTHOR]),
        ),
        // A save always fails here, to show what a failure looks like.
        http.patch(
          '*/api/workspaces/alpha-team/projects/WEB/tasks/WEB-12',
          () => new HttpResponse(null, { status: 503 }),
        ),
      ],
    });
    return {};
  },
];

export const Default: Story = { loaders };

const file = (end: number, name: string) => ({
  id: `0198e99f-5b4d-7b3f-b58f-0e675c876ef${String(end)}`,
  uploaderId: AUTHOR.id,
  name,
  size: 123_456_789,
  mime: 'application/pdf',
  status: 'READY' as const,
  width: null,
  height: null,
  createdAt: task.createdAt,
});

/** Files, a long overdue deadline and words with no place to break: check it at 320 px. */
export const Crowded: Story = {
  args: {
    task: {
      ...task,
      title: `Release ${'unbreakable'.repeat(6)}`,
      description: 'unbreakable'.repeat(12),
      // Before the clock of the screenshot tests, so it shows as overdue there.
      dueAt: '2026-11-15T12:00:00.000Z',
      blockedReason: 'Waiting for the review',
      files: [
        file(1, 'quarterly-report-final-version-reviewed-by-everybody.pdf'),
        file(2, 'a.pdf'),
      ],
    },
  },
  loaders,
};

/** The three states of the deadline: the card is as high in each on a narrow screen. */
export const DueNone: Story = { args: { task: { ...task, dueAt: null } }, loaders };
export const DueLater: Story = {
  args: { task: { ...task, dueAt: '2027-06-15T12:00:00.000Z' } },
  loaders,
};
export const DueOverdue: Story = {
  args: { task: { ...task, dueAt: '2026-11-15T12:00:00.000Z' } },
  loaders,
};
