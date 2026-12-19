// `API_LOG_LEVEL=` (empty) is how .env.example and compose.prod.yml spell "the default level".
// The env schema reads it as unset, but ConfigService then hands out the empty string from
// process.env, and pino throws on it: the api must still start.
import { type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.API_LOG_LEVEL = '';
});

import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';

let app: INestApplication | undefined;

// The boot lives in beforeAll as in the other specs that start the whole AppModule: the time it
// takes is then bounded by hookTimeout, not by the timeout of the test's own assertions (UL-764).
beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = configureApp(moduleRef.createNestApplication({ logger: false }));
  await app.listen(0, '127.0.0.1');
});

afterAll(async () => {
  await app?.close();
});

it('starts with an empty API_LOG_LEVEL', async () => {
  if (!app) throw new Error('the app did not start');
  const response = await fetch(`${await app.getUrl()}/api/health`);
  expect(response.status).toBe(200);
});
