import { describe, expect, it } from 'vitest';
import { ERROR_MESSAGES } from './errors.js';
import { toValidationIssue } from './validation-issue.js';
import {
  AI_PROVIDER_CHECK_ERROR_CODES,
  AI_PROVIDER_KEY_MAX_LENGTH,
  UpdateWorkspaceAiSettingsRequestSchema,
  WorkspaceAiSettingsResponseSchema,
  WorkspaceAiSettingsTestResponseSchema,
} from './workspace-ai-settings.js';

const body = {
  baseUrl: 'https://api.example.com/v1',
  chatModel: 'vendor/model:free',
  apiKey: 'unit-key-0123456789',
  enabled: true,
  dailyTokenBudget: null,
  rpmLimit: 20,
  base: null,
};
const parse = (change: object) =>
  UpdateWorkspaceAiSettingsRequestSchema.safeParse({ ...body, ...change });

describe('UpdateWorkspaceAiSettingsRequestSchema', () => {
  it('trims the texts and takes a form without a key', () => {
    expect(parse({ apiKey: ` ${body.apiKey}\n`, chatModel: ' m ' }).data).toEqual({
      ...body,
      chatModel: 'm',
    });
    expect(parse({ apiKey: undefined }).success).toBe(true);
  });

  it.each([
    ['an empty key', { apiKey: ' ' }],
    ['a null key', { apiKey: null }],
    ['a key with a space', { apiKey: 'unit key' }],
    ['a key with a line break inside', { apiKey: 'unit\r\nx-header: 1' }],
    ['a key that is no ASCII', { apiKey: 'ключ' }],
    ['a key too long', { apiKey: 'k'.repeat(AI_PROVIDER_KEY_MAX_LENGTH + 1) }],
    ['a model with a null character', { chatModel: 'a\u0000b' }],
    ['a budget of zero', { dailyTokenBudget: 0 }],
    ['a fraction', { rpmLimit: 1.5 }],
    ['a form without its base', { base: undefined }],
    ['a form without a limit', { rpmLimit: undefined }],
    ['a misspelled field', { apikey: 'unit-key' }],
  ])('refuses %s', (_name, change) => {
    expect(parse(change).success).toBe(false);
  });

  it('does not repeat a refused key in the issue', () => {
    const key = 'unit secret key';
    const issues = UpdateWorkspaceAiSettingsRequestSchema.safeParse(
      { ...body, apiKey: key },
      { reportInput: true },
    ).error!.issues.map(toValidationIssue);
    expect(issues).toMatchObject([{ path: 'apiKey', code: 'validation.invalid_format' }]);
    expect(JSON.stringify(issues)).not.toContain(key);
  });
});

it('WorkspaceAiSettingsResponseSchema drops a key that gets into it', () => {
  const own = {
    ...body,
    apiKeyLast4: null,
    apiKeyUsable: true,
    version: '00000000-0000-4000-8000-000000000001',
    lastCheckedAt: null,
    lastCheckError: null,
  };
  expect(
    JSON.stringify(WorkspaceAiSettingsResponseSchema.parse({ available: true, own })),
  ).not.toContain(body.apiKey);
});

describe('WorkspaceAiSettingsTestResponseSchema', () => {
  const parse = (error: unknown) => WorkspaceAiSettingsTestResponseSchema.safeParse({ error });

  it('takes the codes of a check, and null when it went well', () => {
    for (const code of [...AI_PROVIDER_CHECK_ERROR_CODES, null]) {
      expect(parse(code).data).toEqual({ error: code });
    }
    expect(Object.keys(ERROR_MESSAGES)).toEqual(
      expect.arrayContaining([...AI_PROVIDER_CHECK_ERROR_CODES]),
    );
  });

  it.each(['ai.generation_failed', 'Incorrect API key provided', undefined])(
    'refuses %s',
    (error) => {
      expect(parse(error).success).toBe(false);
    },
  );
});
