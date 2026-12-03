import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { screen, userEvent } from 'storybook/test';
import { HttpResponse, http } from 'msw';
import type { RequestHandler } from 'msw';
import { startApiMocks } from '@/shared/api-mocks';
import { VerifyLinkCard } from './verify-link-card';

const meta = {
  title: 'Pages/VerifyEmail',
  component: VerifyLinkCard,
  args: { token: 'demo-token', onRequestNew: () => undefined },
  parameters: {
    // The card navigates with useRouter: mount the framework's App Router mock.
    nextjs: { appDirectory: true },
  },
} satisfies Meta<typeof VerifyLinkCard>;

export default meta;
type Story = StoryObj<typeof meta>;

/**
 * Starts the worker before the story renders; `handlers` override the default mock set. Each
 * outcome story overrides the verify endpoint itself: the mock's 'valid' token is single-use,
 * so relying on it would make the story depend on the order stories are opened in.
 */
const withApiMocks = (...handlers: RequestHandler[]): NonNullable<Story['loaders']> => [
  async () => {
    await startApiMocks({
      workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
      handlers,
    });
    return {};
  },
];

// Opening the link spends nothing: the token goes only when the person presses the button.
export const Ready: Story = {};

const pressConfirm: Story['play'] = async () => {
  await userEvent.click(await screen.findByRole('button', { name: /Confirm|Подтвердить/ }));
};

export const Confirmed: Story = {
  loaders: withApiMocks(
    http.post('*/api/auth/verify-email', () => HttpResponse.json({ status: 'confirmed' })),
  ),
  play: pressConfirm,
};

export const AlreadyUsed: Story = {
  loaders: withApiMocks(
    http.post('*/api/auth/verify-email', () =>
      HttpResponse.json(
        {
          statusCode: 409,
          message: 'Email verification link has already been used',
          error: 'Conflict',
        },
        { status: 409 },
      ),
    ),
  ),
  play: pressConfirm,
};

export const Expired: Story = {
  loaders: withApiMocks(
    http.post('*/api/auth/verify-email', () =>
      HttpResponse.json(
        {
          statusCode: 410,
          message: 'Email verification link has expired or is invalid',
          error: 'Gone',
        },
        { status: 410 },
      ),
    ),
  ),
  play: pressConfirm,
};

export const Failed: Story = {
  loaders: withApiMocks(http.post('*/api/auth/verify-email', () => HttpResponse.error())),
  play: pressConfirm,
};

/** The dead-link outcome in Russian, whatever the toolbar says. */
export const ExpiredRussian: Story = { ...Expired, globals: { locale: 'ru' } };
