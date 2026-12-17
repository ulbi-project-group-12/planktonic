import { describe, expect, it } from 'vitest';
import { validateEnv } from './env.js';
import { validateWorkerEnv } from './worker-env.js';

// UL-382: the LLM variables belong to the worker. The api's schema strips them, so the api starts
// without them and never sees the key.
const BASE_ENV = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  S3_ENDPOINT: 'http://127.0.0.1:58333',
  S3_PUBLIC_ENDPOINT: 'https://files.example.test',
  S3_REGION: 'us-east-1',
  S3_BUCKET: 'app-dev',
  S3_ACCESS_KEY_ID: 'test-access-key',
  S3_SECRET_ACCESS_KEY: 'test-secret-key',
};
const AI_ENV = {
  OPENAI_BASE_URL: 'https://openrouter.example.test/api/v1',
  OPENAI_API_KEY: 'unit-openai-key-ul382-worker-env',
  AI_CHAT_MODEL: 'vendor/model:free',
};

function errorOf(raw: Record<string, unknown>): string {
  try {
    validateWorkerEnv({ ...BASE_ENV, ...raw });
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected validateWorkerEnv to throw');
}

describe('validateEnv (api)', () => {
  it('starts without the AI variables and drops them when they are set', () => {
    expect(() => validateEnv(BASE_ENV)).not.toThrow();
    const env = validateEnv({ ...BASE_ENV, ...AI_ENV });
    for (const name of Object.keys(AI_ENV)) expect(env).not.toHaveProperty(name);
  });
});

describe('validateWorkerEnv', () => {
  it('returns the shared env plus the AI variables', () => {
    const env = validateWorkerEnv({ ...BASE_ENV, ...AI_ENV });

    expect(env).toMatchObject({ ...AI_ENV, REDIS_URL: BASE_ENV.REDIS_URL });
  });

  it('allows a worker without any AI variable, empty values included (AI is then off)', () => {
    const env = validateWorkerEnv({
      ...BASE_ENV,
      OPENAI_BASE_URL: '',
      OPENAI_API_KEY: '',
      AI_CHAT_MODEL: '',
    });

    expect(env.OPENAI_BASE_URL).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.AI_CHAT_MODEL).toBeUndefined();
  });

  it('names every variable missing from a partial set', () => {
    const message = errorOf({ OPENAI_API_KEY: AI_ENV.OPENAI_API_KEY });

    expect(message).toContain('OPENAI_BASE_URL');
    expect(message).toContain('AI_CHAT_MODEL');
    expect(message).not.toContain(AI_ENV.OPENAI_API_KEY);
  });

  it.each(['ftp://models.example.test/v1', 'not a url', 'https://api.example.test/v1?key=1'])(
    'rejects OPENAI_BASE_URL=%s',
    (OPENAI_BASE_URL) => {
      expect(errorOf({ ...AI_ENV, OPENAI_BASE_URL })).toContain('OPENAI_BASE_URL');
    },
  );

  it('still applies the shared rules', () => {
    expect(() => validateWorkerEnv({ ...AI_ENV })).toThrow(/DATABASE_URL/);
  });
});
