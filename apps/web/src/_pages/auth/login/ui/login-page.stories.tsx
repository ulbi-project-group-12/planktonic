import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { HttpResponse, http } from 'msw';
import { startApiMocks } from '@/shared/api-mocks';
import { LoginPage } from './login-page';

const meta = {
  title: 'pages/LoginPage',
  component: LoginPage,
  parameters: {
    layout: 'fullscreen',
    nextjs: { appDirectory: true, navigation: { pathname: '/login' } },
  },
} satisfies Meta<typeof LoginPage>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  loaders: [
    async () => {
      await startApiMocks({
        workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
        handlers: [
          // The form asks for passkey options by itself (autofill): no passkeys here.
          http.post('*/api/auth/login/passkey/options', () =>
            HttpResponse.json({ statusCode: 503, message: 'no passkeys' }, { status: 503 }),
          ),
        ],
      });
      return {};
    },
  ],
};
