import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { HttpResponse, http } from 'msw';
import type { ProjectListMembers200Item } from '@/shared/api';
import { startApiMocks } from '@/shared/api-mocks';
import { ProjectMembersSection } from './project-members-section';

const PROJECT = '*/api/workspaces/alpha-team/projects/WEB';

const meta = {
  title: 'pages/ProjectMembersSection',
  component: ProjectMembersSection,
  args: { workspaceSlug: 'alpha-team', projectKey: 'WEB' },
  parameters: { layout: 'fullscreen', nextjs: { appDirectory: true } },
} satisfies Meta<typeof ProjectMembersSection>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The api lists a blocked member only for a viewer who may remove them (UL-1106). */
export const BlockedMember: Story = {
  loaders: [
    async () => {
      const row = (id: string, name: string, role: 'ADMIN' | 'MEMBER') => ({
        userId: `019a8f00-0000-7000-8000-${id.padStart(12, '0')}`,
        name,
        role,
        avatarUrl: null,
      });
      let members: ProjectListMembers200Item[] = [
        row('1', 'Александр Касиков', 'ADMIN'),
        { ...row('2', 'Константин Константинопольский-Заречный', 'MEMBER'), blocked: true },
        row('3', 'Мария Соколова', 'MEMBER'),
      ];
      await startApiMocks({
        workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
        handlers: [
          http.get(PROJECT, () =>
            HttpResponse.json({
              id: 'p1',
              name: 'Веб приложение',
              key: 'WEB',
              description: '',
              canCreateChannel: true,
              canEditProject: true,
              memberRole: 'ADMIN',
              canManageMembers: true,
              canReadTasks: true,
              canLeaveProject: true,
            }),
          ),
          http.get(`${PROJECT}/members`, () => HttpResponse.json(members)),
          http.delete(`${PROJECT}/members/:userId`, ({ params }) => {
            members = members.filter(({ userId }) => userId !== params.userId);
            return new HttpResponse(null, { status: 204 });
          }),
        ],
      });
      return {};
    },
  ],
};
