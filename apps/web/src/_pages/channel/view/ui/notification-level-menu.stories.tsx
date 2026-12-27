import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { http, HttpResponse } from 'msw';
import { screen, userEvent } from 'storybook/test';
import { type NotificationLevel, SetNotificationLevelRequestSchema } from '@app/contracts';
import { startApiMocks } from '@/shared/api-mocks';
import { NotificationLevelMenu } from './notification-level-menu';

const meta = {
  title: 'pages/ChannelView/NotificationLevelMenu',
  component: NotificationLevelMenu,
  args: { channelId: '0193b3a0-7c1e-7000-8000-000000000011', channelName: 'general' },
} satisfies Meta<typeof NotificationLevelMenu>;

export default meta;
type Story = StoryObj<typeof meta>;

/** `own`: the channel's level, if it has one; `project`: its project's. */
const withLevel = (own?: NotificationLevel, project?: NotificationLevel): Story => ({
  loaders: [
    async () => {
      // What the story's "server" holds: a PUT changes what the next GET answers.
      let stored = own;
      const answer = () => {
        if (stored) return HttpResponse.json({ level: stored, source: 'CHANNEL' });
        if (project) return HttpResponse.json({ level: project, source: 'PROJECT' });
        return HttpResponse.json({ level: 'ALL', source: 'DEFAULT' });
      };
      await startApiMocks({
        workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
        handlers: [
          http.get('*/api/channels/:channelId/notification-level', answer),
          http.delete('*/api/channels/:channelId/notification-level', () => {
            stored = undefined;
            return new HttpResponse(null, { status: 204 });
          }),
          http.put('*/api/channels/:channelId/notification-level', async ({ request }) => {
            ({ level: stored } = SetNotificationLevelRequestSchema.parse(await request.json()));
            return answer();
          }),
        ],
      });
      return {};
    },
  ],
  play: async () => {
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole('button', { name: /(Channel notifications|Уведомления канала):/ }),
    );
  },
});

export const All: Story = withLevel('ALL');
export const Mentions: Story = withLevel('MENTIONS');
export const Nothing: Story = withLevel('NONE');
export const Default: Story = withLevel();
export const FromProject: Story = withLevel(undefined, 'MENTIONS');
