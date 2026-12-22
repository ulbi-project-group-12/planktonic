import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { HttpResponse, http } from 'msw';
import { fn, screen, userEvent } from 'storybook/test';
import { startApiMocks } from '@/shared/api-mocks';
import { SupersedeDecisionDialog } from './supersede-decision-dialog';

const meta = {
  title: 'Pages/Project/Decisions/SupersedeDecisionDialog',
  component: SupersedeDecisionDialog,
  parameters: { layout: 'fullscreen' },
  args: {
    workspaceSlug: 'team',
    projectKey: 'WEB',
    decision: {
      id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
      title: 'Use PostgreSQL for the main database',
      body: 'We need transactions and JSON; the team already knows it.',
    },
    onClose: fn(),
  },
} satisfies Meta<typeof SupersedeDecisionDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

/** A title at its limit without a single space, and a body longer than the field. */
export const LongTexts: Story = {
  args: {
    decision: {
      id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
      title: 'PostgreSQL'.repeat(12),
      body: 'We need transactions and JSON; the team already knows it.\n\n'.repeat(20),
    },
  },
};

/** Somebody replaced the decision first: the typed text stays, with a hint what to do. */
export const AlreadyReplaced: Story = {
  loaders: [
    async () => {
      await startApiMocks({
        workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
        handlers: [
          http.post('*/api/workspaces/:slug/projects/:key/decisions/:decisionId/supersede', () =>
            HttpResponse.json(
              {
                statusCode: 409,
                code: 'decision.already_superseded',
                message: 'The decision has already been replaced',
                error: 'Conflict',
              },
              { status: 409 },
            ),
          ),
        ],
      });
      return {};
    },
  ],
  play: async () => {
    // Both languages: the story also runs in Russian.
    await userEvent.type(
      await screen.findByLabelText(/^(Why the decision changed|Почему решение изменилось)/),
      'The licence changed, and we need a free database.',
    );
    await userEvent.click(
      screen.getByRole('button', { name: /^(Replace decision|Заменить решение)$/ }),
    );
    await screen.findByRole('alert');
  },
};

export const AlreadyReplacedRussian: Story = { ...AlreadyReplaced, globals: { locale: 'ru' } };
