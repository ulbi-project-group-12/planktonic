import type { WorkspaceAiProvider, WorkspaceAiSettingsResponse } from '@app/contracts';

/** A stored own provider of a workspace (UL-537), as the api answers it. */
export function aiProviderMock(change: Partial<WorkspaceAiProvider> = {}): WorkspaceAiProvider {
  return {
    baseUrl: 'https://api.example.com/v1',
    chatModel: 'example-chat',
    apiKeyLast4: 'wxyz',
    apiKeyUsable: true,
    enabled: false,
    dailyTokenBudget: null,
    rpmLimit: null,
    version: '00000000-0000-4000-8000-000000000001',
    lastCheckedAt: null,
    lastCheckError: null,
    ...change,
  };
}

/** The answer of `GET ai-settings`. */
export function aiSettingsMock(
  own: WorkspaceAiProvider | null = null,
  available = true,
): WorkspaceAiSettingsResponse {
  return { available, own };
}
