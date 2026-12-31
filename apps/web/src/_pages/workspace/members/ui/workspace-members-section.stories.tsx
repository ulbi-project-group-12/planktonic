import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { HttpResponse, delay, http } from 'msw';
import type { RequestHandler } from 'msw';
import type { WorkspaceListMembers200Item } from '@/shared/api';
import { startApiMocks } from '@/shared/api-mocks';
import { WorkspaceMembersSection } from './workspace-members-section';

const SLUG = 'alpha-team';

const meta = {
  title: 'pages/WorkspaceMembersSection',
  component: WorkspaceMembersSection,
  parameters: { nextjs: { appDirectory: true } },
  args: { workspaceSlug: SLUG },
} satisfies Meta<typeof WorkspaceMembersSection>;

export default meta;
type Story = StoryObj<typeof meta>;

const withApiMocks = (...handlers: RequestHandler[]): NonNullable<Story['loaders']> => [
  async () => {
    await startApiMocks({
      workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
      handlers,
    });
    return {};
  },
];

const roster: WorkspaceListMembers200Item[] = [
  {
    userId: '019a8f00-0000-7000-8000-000000000001',
    name: 'Вера Панова',
    role: 'MEMBER',
  },
  {
    userId: '019a8f00-0000-7000-8000-000000000002',
    name: 'Александр Касиков',
    role: 'OWNER',
  },
  {
    userId: '019a8f00-0000-7000-8000-000000000003',
    name: 'Мария Соколова',
    role: 'ADMIN',
  },
];

const viewerRoleHandler = (role: 'OWNER' | 'ADMIN' | 'MEMBER') =>
  http.get(`*/api/workspaces/${SLUG}`, () =>
    HttpResponse.json({
      id: '019a8f00-0000-7000-8000-000000000010',
      name: 'Alpha Team',
      slug: SLUG,
      role,
      canCreateProject: true,
    }),
  );

const membersHandler = http.get(`*/api/workspaces/${SLUG}/members`, () =>
  HttpResponse.json(roster),
);

/** Stateful members + PATCH: the story's role dropdown actually switches roles. */
const interactiveHandlers = () => {
  const members = roster.map((item) => ({ ...item }));
  return [
    http.get(`*/api/workspaces/${SLUG}/members`, () => HttpResponse.json(members)),
    http.patch(`*/api/workspaces/${SLUG}/members/:userId/role`, async ({ params, request }) => {
      const { role } = (await request.json()) as { role: (typeof members)[number]['role'] };
      const target = members.find((item) => item.userId === params.userId);
      if (!target) {
        return HttpResponse.json(
          { statusCode: 404, message: 'Workspace member not found' },
          { status: 404 },
        );
      }
      target.role = role;
      return HttpResponse.json(target);
    }),
    http.get(`*/api/workspaces/${SLUG}`, () =>
      HttpResponse.json({
        id: '019a8f00-0000-7000-8000-000000000010',
        name: 'Alpha Team',
        slug: SLUG,
        role: members.find((item) => item.name === 'Александр Касиков')?.role,
        canCreateProject: true,
      }),
    ),
    http.post(`*/api/workspaces/${SLUG}/members/:userId/ownership`, ({ params }) => {
      for (const item of members) if (item.role === 'OWNER') item.role = 'ADMIN';
      const target = members.find((item) => item.userId === params.userId);
      if (target) target.role = 'OWNER';
      return HttpResponse.json(target);
    }),
  ];
};

export const OwnerView: Story = {
  name: 'Owner — changes roles, transfers the workspace',
  loaders: withApiMocks(...interactiveHandlers()),
};

/** The api lists the blocked only for a viewer who may remove them (UL-1106). */
const blockedHandlers = (viewer: 'OWNER' | 'ADMIN') => {
  let members: WorkspaceListMembers200Item[] = [
    ...roster.map((item) =>
      item.role === 'OWNER' && viewer === 'ADMIN' ? { ...item, blocked: true as const } : item,
    ),
    {
      userId: '019a8f00-0000-7000-8000-000000000004',
      name: 'Константин Константинопольский-Заречный',
      role: 'MEMBER',
      blocked: true,
    },
  ];
  return [
    viewerRoleHandler(viewer),
    http.get(`*/api/workspaces/${SLUG}/members`, () => HttpResponse.json(members)),
    http.delete(`*/api/workspaces/${SLUG}/members/:userId`, ({ params }) => {
      members = members.filter(({ userId }) => userId !== params.userId);
      return new HttpResponse(null, { status: 204 });
    }),
  ];
};

export const BlockedMember: Story = {
  name: 'Blocked member — marked, can be removed',
  loaders: withApiMocks(...blockedHandlers('OWNER')),
};

export const BlockedOwner: Story = {
  name: 'Blocked owner — marked, no button',
  loaders: withApiMocks(...blockedHandlers('ADMIN')),
};

export const AdminView: Story = {
  name: 'Admin — read only',
  loaders: withApiMocks(viewerRoleHandler('ADMIN'), membersHandler),
};

export const MemberView: Story = {
  name: 'Member — read only',
  loaders: withApiMocks(viewerRoleHandler('MEMBER'), membersHandler),
};

export const Loading: Story = {
  loaders: withApiMocks(
    viewerRoleHandler('OWNER'),
    http.get(`*/api/workspaces/${SLUG}/members`, async () => {
      await delay('infinite');
    }),
  ),
};

export const LoadError: Story = {
  loaders: withApiMocks(
    viewerRoleHandler('OWNER'),
    http.get(`*/api/workspaces/${SLUG}/members`, () =>
      HttpResponse.json({ statusCode: 500, message: 'Boom' }, { status: 500 }),
    ),
  ),
};

export const NoRights: Story = {
  loaders: withApiMocks(
    viewerRoleHandler('MEMBER'),
    http.get(`*/api/workspaces/${SLUG}/members`, () =>
      HttpResponse.json({ statusCode: 403, message: 'Forbidden' }, { status: 403 }),
    ),
  ),
};

export const ChangeError: Story = {
  name: 'Role change error',
  loaders: withApiMocks(
    viewerRoleHandler('OWNER'),
    membersHandler,
    http.patch(`*/api/workspaces/${SLUG}/members/:userId/role`, () =>
      HttpResponse.json({ statusCode: 500, message: 'Boom' }, { status: 500 }),
    ),
  ),
};

export const Empty: Story = {
  loaders: withApiMocks(
    viewerRoleHandler('OWNER'),
    http.get(`*/api/workspaces/${SLUG}/members`, () => HttpResponse.json([])),
  ),
};

/** The owner's view in Russian, whatever the toolbar says. */
export const OwnerViewRussian: Story = {
  name: 'Owner — changes roles (Russian)',
  globals: { locale: 'ru' },
  loaders: OwnerView.loaders,
};
