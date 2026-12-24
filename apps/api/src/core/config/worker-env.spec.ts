import { describe, expect, it } from 'vitest';
import { validateEnv } from './env.js';
import { AI_CHUNK_DIM, validateWorkerEnv } from './worker-env.js';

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
const EMBED_ENV = {
  EMBED_BASE_URL: 'https://embeddings.example.test/v1',
  EMBED_API_KEY: 'unit-embed-key-ul387-worker-env',
  AI_EMBED_MODEL: 'bge-m3',
  EMBED_DIM: '1024',
};
const EMBED_LIMITS = {
  AI_EMBED_BATCH_SIZE: '25',
  AI_SHARED_EMBED_TPD: '500000',
  AI_SHARED_EMBED_RPM: '60',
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
    const workerOnly = { ...AI_ENV, ...EMBED_ENV, ...EMBED_LIMITS };
    const env = validateEnv({ ...BASE_ENV, ...workerOnly });
    for (const name of Object.keys(workerOnly)) expect(env).not.toHaveProperty(name);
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

// UL-387: the embedding provider is a second, independent one.
describe('validateWorkerEnv, embeddings', () => {
  it('returns the provider and its limits, without a chat provider', () => {
    const env = validateWorkerEnv({ ...BASE_ENV, ...EMBED_ENV, ...EMBED_LIMITS });

    expect(env).toMatchObject({
      ...EMBED_ENV,
      EMBED_DIM: AI_CHUNK_DIM,
      AI_EMBED_BATCH_SIZE: 25,
      AI_SHARED_EMBED_TPD: 500_000,
      AI_SHARED_EMBED_RPM: 60,
    });
    expect(env.OPENAI_API_KEY).toBeUndefined();
  });

  it('starts without the variables, empty values included, and has default limits', () => {
    const empty = Object.fromEntries(
      Object.keys({ ...EMBED_ENV, ...EMBED_LIMITS }).map((name) => [name, '']),
    );
    for (const raw of [{}, empty]) {
      const env = validateWorkerEnv({ ...BASE_ENV, ...AI_ENV, ...raw });
      const set = Object.entries(env).filter(([name, value]) => name in EMBED_ENV && value);
      expect(set).toEqual([]);
      expect(env).toMatchObject({
        AI_EMBED_BATCH_SIZE: 10,
        AI_SHARED_EMBED_TPD: 9_000_000,
        AI_SHARED_EMBED_RPM: 300,
      });
    }
  });

  it.each(Object.keys(EMBED_ENV))('refuses a set without %s and names it', (name) => {
    const message = errorOf({ ...EMBED_ENV, [name]: '' });

    expect(message).toContain(`${name}: is required`);
    expect(message).not.toContain(EMBED_ENV.EMBED_API_KEY);
  });

  it('names every missing variable of the set', () => {
    const message = errorOf({ EMBED_DIM: '1024' });

    for (const name of ['EMBED_BASE_URL', 'EMBED_API_KEY', 'AI_EMBED_MODEL']) {
      expect(message).toContain(`${name}: is required`);
    }
  });

  it.each(['768', '1024.5', 'many'])('refuses EMBED_DIM=%s', (EMBED_DIM) => {
    expect(errorOf({ ...EMBED_ENV, EMBED_DIM })).toContain('EMBED_DIM');
  });

  it.each([
    ['EMBED_BASE_URL', 'https://embeddings.example.test/v1?key=1'],
    ['AI_EMBED_BATCH_SIZE', '0'],
    ['AI_EMBED_BATCH_SIZE', '101'],
    ['AI_SHARED_EMBED_TPD', '99999'],
    ['AI_SHARED_EMBED_RPM', '0'],
  ])('refuses %s=%s', (name, value) => {
    expect(errorOf({ ...EMBED_ENV, [name]: value })).toContain(name);
  });

  it('refuses a day limit that a full batch could never fit', () => {
    const limits = { AI_EMBED_BATCH_SIZE: '100', AI_SHARED_EMBED_TPD: '100000' };

    expect(errorOf({ ...EMBED_ENV, ...limits })).toContain('AI_SHARED_EMBED_TPD');
  });

  it('reports the problems of both providers at once', () => {
    const message = errorOf({ AI_CHAT_MODEL: 'vendor/model', AI_EMBED_MODEL: 'bge-m3' });

    expect(message).toContain('OPENAI_API_KEY');
    expect(message).toContain('EMBED_API_KEY');
  });
});
