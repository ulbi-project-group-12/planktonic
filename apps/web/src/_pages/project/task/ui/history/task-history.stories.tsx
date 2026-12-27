import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { HttpResponse, http } from 'msw';
import type { TaskEventResponse } from '@app/contracts';
import { startApiMocks } from '@/shared/api-mocks';
import { TaskHistory } from './task-history';

const meta = {
  title: 'Pages/Task/TaskHistory',
  component: TaskHistory,
  args: { workspaceSlug: 'team', projectKey: 'WEB', taskKey: 'WEB-12', version: 1 },
  render: (args) => (
    <div className="w-[min(44rem,90vw)]">
      <TaskHistory {...args} />
    </div>
  ),
} satisfies Meta<typeof TaskHistory>;

export default meta;

type Story = StoryObj<typeof meta>;

const withEvents = (events: TaskEventResponse[]): NonNullable<Story['loaders']> => [
  async () => {
    await startApiMocks({
      workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
      handlers: [
        http.get('*/api/workspaces/:slug/projects/:key/tasks/:taskKey/events', () =>
          HttpResponse.json({ events, nextCursor: null }),
        ),
      ],
    });
    return {};
  },
];

const moved = (change: Partial<TaskEventResponse>): TaskEventResponse => ({
  id: '1',
  kind: 'STATUS',
  actorType: 'GITHUB',
  actor: null,
  deliveryId: null,
  before: 'In progress',
  after: 'Review',
  createdAt: '2026-12-03T09:00:00.000Z',
  ...change,
});

export const Person: Story = {
  loaders: withEvents([
    moved({
      actorType: 'USER',
      actor: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2', name: 'Ann' },
    }),
  ]),
};

export const GithubWithPullRequest: Story = {
  loaders: withEvents([
    moved({
      pullRequest: {
        number: 123,
        title: 'WEB-12 Sign in with a passkey',
        url: 'https://github.com/acme/web/pull/123',
      },
    }),
  ]),
};

/** For a reader who may not see the repository, and after it is disconnected. */
export const GithubWithoutPullRequest: Story = {
  loaders: withEvents([moved({ pullRequest: null })]),
};
