import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { aiOfferedHandler, aiRequestHandlers, startApiMocks } from '@/shared/api-mocks';
import { AiPanel } from './ai-panel';

const meta = {
  title: 'widgets/AiPanel',
  component: AiPanel,
  args: { workspaceSlug: 'story-ai-panel' },
  loaders: [
    async () => {
      await startApiMocks({
        workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
        handlers: [aiOfferedHandler(), ...aiRequestHandlers('done')],
      });
      return {};
    },
  ],
} satisfies Meta<typeof AiPanel>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The header button; it opens the panel in its dialog. */
export const Default: Story = {};
