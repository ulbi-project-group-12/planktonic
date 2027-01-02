// REST mocks for tests, stories and the opt-in dev mode. Application code imports hooks from
// `@/shared/api` and never from here, so MSW and faker stay out of the application bundle.
// The Vitest server is a separate segment, `@/shared/api-mocks-node`: it needs `msw/node`,
// which a browser bundle (Storybook) cannot load.
export * from '../api/generated/api.msw';
export { aiOfferedHandler } from './ai-offered';
export { aiProviderMock, aiSettingsMock } from './ai-settings';
export {
  AI_REQUEST_MOCK_ID,
  AI_REQUEST_MOCK_SCENARIOS,
  aiQuotaExhaustedMock,
  aiRequestHandlers,
  aiRequestMock,
  aiTaskDraftsHandlers,
  aiTaskDraftsMock,
  type AiRequestMockScenario,
} from './ai-requests';
export { mockMoveTask, mockPositionBetween } from './board';
export { noStandupSummaryMock, standupSummaryMock } from './standup-summary';
export { rateLimited } from './rate-limit';
export { startApiMocks, type StartApiMocksOptions } from './browser';
export {
  createApiHandlers,
  type CreateApiHandlersOptions,
  MOCK_EMAIL_LINK_CODE,
  mockTaskUpdateServerError,
} from './handlers';
export {
  createAdminHandlers,
  MOCK_ADMIN_CODE,
  MOCK_ADMIN_RATE_LIMITED_CODE,
  type MockAdminOptions,
} from './admin';
export {
  mockAdminUser,
  mockAdminWorkspace,
  type MockAdminUser,
  type MockAdminWorkspace,
} from './admin-directory';
