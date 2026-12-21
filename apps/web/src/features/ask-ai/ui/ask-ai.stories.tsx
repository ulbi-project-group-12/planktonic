import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { AI_REQUEST_MOCK_ID, aiRequestHandlers, startApiMocks } from '@/shared/api-mocks';
import type { AiRequestMockScenario } from '@/shared/api-mocks';
import { clearStoredRequestId, storeRequestId } from '../model/stored-request';
import { AskAi } from './ask-ai';

const meta = {
  title: 'features/AskAi',
  component: AskAi,
  args: { workspaceSlug: 'alpha-team' },
  decorators: [
    (Story) => (
      <div className="w-[min(32rem,90vw)] text-body-s text-fg-secondary">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof AskAi>;

export default meta;
type Story = StoryObj<typeof meta>;

/**
 * A story per state: mocks of one scenario, and the panel as it reopens on a stored question.
 * Every state has an id of its own, so no story shows another one's cached answer.
 */
function state(
  scenario: AiRequestMockScenario,
  requestId: string | null,
): Pick<Story, 'loaders' | 'args'> {
  const workspaceSlug = `story-${scenario}${requestId === null ? '-empty' : ''}`;
  return {
    args: { workspaceSlug },
    loaders: [
      async () => {
        await startApiMocks({
          workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
          handlers: aiRequestHandlers(scenario),
        });
        if (requestId === null) clearStoredRequestId(workspaceSlug);
        else storeRequestId(workspaceSlug, requestId);
        return {};
      },
    ],
  };
}

const id = (suffix: string) => AI_REQUEST_MOCK_ID.slice(0, -suffix.length) + suffix;

export const Empty: Story = state('queued', null);
export const Queued: Story = state('queued', id('1'));
export const Running: Story = state('running', id('2'));
export const Done: Story = state('done', id('3'));
export const Failed: Story = state('error', id('4'));
