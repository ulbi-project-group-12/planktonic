import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appConfigModule } from './config.module.js';
import { validateWorkerEnv } from './worker-env.js';

// UL-585: ConfigService hands out the validated env only, never the raw process.env. The base
// variables (database, Redis, S3, secrets) come from vitest.config.ts.
async function configService(
  module: ReturnType<typeof appConfigModule> = appConfigModule(),
): Promise<ConfigService> {
  const moduleRef = await Test.createTestingModule({ imports: [module] }).compile();
  return moduleRef.get(ConfigService);
}

describe('appConfigModule', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns undefined for a variable compose passes as '' (the schema reads it as unset)", async () => {
    vi.stubEnv('APPLE_SIGNIN_PRIVATE_KEY', '');
    vi.stubEnv('APPLE_SIGNIN_KEY_ID', '');
    const config = await configService();

    expect(config.get('APPLE_SIGNIN_PRIVATE_KEY')).toBeUndefined();
    expect(config.get('APPLE_SIGNIN_KEY_ID')).toBeUndefined();
  });

  it('does not read a process variable that the schema does not declare', async () => {
    vi.stubEnv('UL585_NOT_IN_SCHEMA', 'raw');
    const config = await configService();

    expect(config.get('UL585_NOT_IN_SCHEMA')).toBeUndefined();
  });

  it('still returns validated values, with schema defaults applied', async () => {
    vi.stubEnv('APPLE_SIGNIN_KEY_ID', 'ABCDE12345');
    vi.stubEnv('API_PORT', '');
    const config = await configService();

    expect(config.get('APPLE_SIGNIN_KEY_ID')).toBe('ABCDE12345');
    expect(config.get('API_PORT')).toBe(3001);
    expect(config.get('REDIS_URL')).toBe('redis://127.0.0.1:1');
  });

  // UL-382: the LLM variables are read by the worker's config only.
  it('hands the AI variables to the worker and never to the api', async () => {
    vi.stubEnv('OPENAI_BASE_URL', 'https://models.example.test/v1');
    vi.stubEnv('OPENAI_API_KEY', 'unit-openai-key-ul382-config');
    vi.stubEnv('AI_CHAT_MODEL', 'vendor/model');

    const api = await configService();
    const worker = await configService(appConfigModule(validateWorkerEnv));

    expect(api.get('OPENAI_API_KEY')).toBeUndefined();
    expect(api.get('OPENAI_BASE_URL')).toBeUndefined();
    expect(worker.get('OPENAI_API_KEY')).toBe('unit-openai-key-ul382-config');
    expect(worker.get('AI_CHAT_MODEL')).toBe('vendor/model');
  });
});
