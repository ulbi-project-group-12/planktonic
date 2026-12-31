import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { createAdminHandlers, mockAdminUser, startApiMocks } from '@/shared/api-mocks';
import { AdminUserPage } from './admin-user-page';

const user = (part: Parameters<typeof mockAdminUser>[1]) =>
  mockAdminUser(2, {
    name: 'Boris Unverified',
    email: 'boris.with.a.rather.long.address@subdomain.example.com',
    sessions: [
      {
        id: '019a8f00-0000-7000-8000-ee0000000009',
        createdAt: '2026-11-19T08:00:00.000Z',
        lastUsedAt: '2026-11-20T10:00:00.000Z',
        expiresAt: '2026-12-19T08:00:00.000Z',
        current: false,
      },
    ],
    ...part,
  });

const meta = {
  title: 'pages/AdminUserCard',
  component: AdminUserPage,
  parameters: {
    layout: 'fullscreen',
    nextjs: {
      appDirectory: true,
      navigation: { segments: [['userId', mockAdminUser(2).id]] },
    },
  },
} satisfies Meta<typeof AdminUserPage>;

export default meta;
type Story = StoryObj<typeof meta>;

const withUser = (
  part: Parameters<typeof mockAdminUser>[1] = {},
): NonNullable<Story['loaders']> => [
  async () => {
    await startApiMocks({
      workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
      handlers: createAdminHandlers({
        role: 'platform_admin',
        modeUntil: new Date(Date.now() + 60 * 60 * 1000),
        users: [user(part)],
      }),
    });
    return {};
  },
];

export const Active: Story = { loaders: withUser() };

export const Blocked: Story = {
  loaders: withUser({
    deactivatedAt: '2026-10-02T12:00:00.000Z',
    deactivationReason: 'Spam in public channels',
    sessions: [],
  }),
};

/** No actions: the api refuses them for a platform admin. */
export const PlatformAdmin: Story = { loaders: withUser({ platformRole: 'PLATFORM_ADMIN' }) };
