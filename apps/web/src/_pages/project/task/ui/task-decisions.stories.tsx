import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { delay, HttpResponse, http } from 'msw';
import { startApiMocks } from '@/shared/api-mocks';
import { TaskDecisions } from './task-decisions';

const meta = {
  title: 'Pages/Project/TaskDecisions',
  component: TaskDecisions,
  args: { workspaceSlug: 'team', projectKey: 'WEB', taskKey: 'WEB-1' },
} satisfies Meta<typeof TaskDecisions>;

export default meta;
type Story = StoryObj<typeof meta>;

const answering = (resolver: () => Response | Promise<Response>): NonNullable<Story['loaders']> => [
  async () => {
    await startApiMocks({
      workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
      handlers: [
        http.get('*/api/workspaces/:slug/projects/:key/tasks/:taskKey/decisions', resolver),
      ],
    });
    return {};
  },
];

const decision = (n: number, title: string, status: string) => ({
  id: `0198e99f-5b4d-7b3f-b58f-0e675c876e0${String(n)}`,
  title,
  status,
});

export const Linked: Story = {
  loaders: answering(() =>
    HttpResponse.json([
      decision(2, 'Use PostgreSQL', 'ACCEPTED'),
      decision(1, 'A rather long decision title, '.repeat(4).trim(), 'SUPERSEDED'),
    ]),
  ),
};

export const LinkedRussian: Story = { ...Linked, globals: { locale: 'ru' } };

export const Empty: Story = { loaders: answering(() => HttpResponse.json([])) };

export const Loading: Story = {
  loaders: answering(async () => {
    await delay('infinite');
    return HttpResponse.json([]);
  }),
};

export const LoadFailed: Story = {
  loaders: answering(() => new HttpResponse(null, { status: 500 })),
};
