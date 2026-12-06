import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { HttpResponse, http } from 'msw';
import type { RequestHandler } from 'msw';
import { startApiMocks } from '@/shared/api-mocks';
import { LinkedAccountsPage } from './linked-accounts-page';

const meta = {
  title: 'Pages/Settings/LinkedAccounts',
  component: LinkedAccountsPage,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof LinkedAccountsPage>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Starts the worker before the story renders; `handlers` override the default mock set. */
const withApiMocks = (...handlers: RequestHandler[]): NonNullable<Story['loaders']> => [
  async () => {
    await startApiMocks({
      workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
      handlers,
    });
    return {};
  },
];

const octocat = {
  provider: 'github',
  login: 'octocat',
  email: 'octocat@users.invalid',
  linkedAt: '2026-11-20T10:00:00.000Z',
};

/** One linked GitHub account: the row with the unlink button. */
export const Linked: Story = {
  loaders: withApiMocks(http.get('*/api/auth/linked-accounts', () => HttpResponse.json([octocat]))),
};

/** Nothing linked yet: the empty state with the link button. */
export const Empty: Story = {
  loaders: withApiMocks(http.get('*/api/auth/linked-accounts', () => HttpResponse.json([]))),
};

export const LoadFailed: Story = {
  loaders: withApiMocks(
    http.get('*/api/auth/linked-accounts', () =>
      HttpResponse.json({ statusCode: 500 }, { status: 500 }),
    ),
  ),
};
