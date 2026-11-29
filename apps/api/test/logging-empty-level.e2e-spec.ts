// `API_LOG_LEVEL=` (empty) is how .env.example and compose.prod.yml spell "the default level".
// The env schema reads it as unset, but ConfigService then hands out the empty string from
// process.env, and pino throws on it: the api must still start.
import { type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.API_LOG_LEVEL = '';
});

import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';

let app: INestApplication | undefined;

afterAll(async () => {
  await app?.close();
});

it('starts with an empty API_LOG_LEVEL', async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = configureApp(moduleRef.createNestApplication({ logger: false }));
  await app.listen(0, '127.0.0.1');

  const response = await fetch(`${await app.getUrl()}/api/health`);
  expect(response.status).toBe(200);
});
