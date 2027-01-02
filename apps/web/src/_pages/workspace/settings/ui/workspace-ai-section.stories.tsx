import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { http, HttpResponse } from 'msw';
import type { WorkspaceAiSettingsResponse } from '@app/contracts';
import { aiProviderMock, aiSettingsMock, startApiMocks } from '@/shared/api-mocks';
import { WorkspaceAiSection } from './workspace-ai-section';

const meta = {
  title: 'Pages/WorkspaceSettings/AiModel',
  component: WorkspaceAiSection,
  args: { workspaceSlug: 'ai-shared' },
  decorators: [
    (Story) => (
      <div className="w-[min(46rem,calc(100vw-2rem))]">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof WorkspaceAiSection>;

export default meta;

type Story = StoryObj<typeof meta>;

const workerUrl = () => new URL('mockServiceWorker.js', window.location.href).href;

/** A story per state, each for a workspace of its own, so that no story shows another's cache. */
function state(
  workspaceSlug: string,
  settings: WorkspaceAiSettingsResponse | 'failed',
  check: string | null = null,
): Pick<Story, 'args' | 'loaders'> {
  return {
    args: { workspaceSlug },
    loaders: [
      async () => {
        await startApiMocks({
          workerUrl: workerUrl(),
          handlers: [
            http.get('*/api/workspaces/:slug', () =>
              HttpResponse.json({
                id: 'ws-1',
                name: 'Team',
                slug: workspaceSlug,
                role: 'OWNER',
                canCreateProject: true,
              }),
            ),
            http.get('*/api/workspaces/:slug/ai-settings', () =>
              settings === 'failed'
                ? HttpResponse.json(
                    { statusCode: 500, code: 'server.internal', message: 'Failed' },
                    { status: 500 },
                  )
                : HttpResponse.json(settings),
            ),
            http.put('*/api/workspaces/:slug/ai-settings', () =>
              HttpResponse.json(
                { statusCode: 409, code: 'request.conflict', message: 'Conflict' },
                { status: 409 },
              ),
            ),
            http.post('*/api/workspaces/:slug/ai-settings/test', () =>
              HttpResponse.json({ error: check }),
            ),
            http.delete(
              '*/api/workspaces/:slug/ai-settings',
              () => new HttpResponse(null, { status: 204 }),
            ),
          ],
        });
        return {};
      },
    ],
  };
}

const connected = aiProviderMock({
  baseUrl: 'https://openrouter.example.com/api/v1',
  chatModel: 'vendor-with-a-long-name/example-chat-model-with-a-long-name',
  enabled: true,
  lastCheckedAt: '2026-12-31T10:00:00.000Z',
});

export const SharedModel: Story = state('ai-shared', aiSettingsMock());

export const OwnModel: Story = state('ai-own', aiSettingsMock(connected));

export const SavedAndSwitchedOff: Story = state('ai-off', aiSettingsMock(aiProviderMock()));

export const KeyUnreadable: Story = state(
  'ai-broken',
  aiSettingsMock({ ...connected, apiKeyUsable: false, lastCheckError: 'ai.provider_unauthorized' }),
);

/** Press "Check connection". */
export const CheckFails: Story = state(
  'ai-check-fails',
  aiSettingsMock(connected),
  'ai.provider_model_not_found',
);

export const SwitchedOffByPlatform: Story = state(
  'ai-unavailable',
  aiSettingsMock(connected, false),
);

export const NotLoaded: Story = state('ai-failed', 'failed');
