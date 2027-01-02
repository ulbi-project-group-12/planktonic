import {
  Body,
  Controller,
  Get,
  HttpException,
  NotFoundException,
  Param,
  PayloadTooLargeException,
  Post,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { configureApp } from '../../app.setup.js';
import { apiError } from './api-error.js';

@Controller('probe')
class ProbeController {
  @Get('coded')
  coded(): never {
    throw apiError(404, 'workspace.not_found');
  }

  @Get('bare')
  bare(): never {
    throw new NotFoundException();
  }

  @Get('text')
  text(): never {
    throw new PayloadTooLargeException('Too big');
  }

  @Get('quota/:code')
  quota(@Param('code') code: string): never {
    throw new HttpException({ code, retryAfterMs: 90_001 }, 429);
  }

  @Post('echo')
  echo(@Body() body: unknown): unknown {
    return body;
  }

  @Get('crash')
  crash(): never {
    throw new Error('driver detail that must not leak');
  }
}

let base: string;
let close: () => Promise<void>;

beforeAll(async () => {
  const module = await Test.createTestingModule({ controllers: [ProbeController] }).compile();
  const app = configureApp(module.createNestApplication({ logger: false }));
  await app.listen(0, '127.0.0.1');
  base = `${await app.getUrl()}/api/probe`;
  close = () => app.close();
});

afterAll(() => close());

async function get(path: string) {
  const response = await fetch(`${base}/${path}`);
  return { status: response.status, body: await response.json() };
}

it('keeps the code a throw site names', async () => {
  await expect(get('coded')).resolves.toEqual({
    status: 404,
    body: {
      statusCode: 404,
      code: 'workspace.not_found',
      message: 'Workspace not found',
      error: 'Not Found',
    },
  });
});

it('gives an uncoded exception the fallback code of its status', async () => {
  await expect(get('bare')).resolves.toEqual({
    status: 404,
    body: { statusCode: 404, code: 'resource.not_found', message: 'Not Found' },
  });
  await expect(get('text')).resolves.toMatchObject({
    status: 413,
    body: { statusCode: 413, code: 'request.too_large', message: 'Too big' },
  });
});

it('answers an unknown error with a generic coded 500', async () => {
  await expect(get('crash')).resolves.toEqual({
    status: 500,
    body: { statusCode: 500, code: 'server.internal', message: 'Internal server error' },
  });
});

it('codes an unknown route and a malformed JSON body', async () => {
  await expect(get('missing')).resolves.toMatchObject({
    status: 404,
    body: { code: 'resource.not_found' },
  });
  const response = await fetch(`${base}/echo`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{',
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ statusCode: 400, code: 'request.invalid' });
});

it('does not quote a malformed JSON body: it may hold a password or a key', async () => {
  const response = await fetch(`${base}/echo`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"k":unit-secret}',
  });
  expect(response.status).toBe(400);
  const text = await response.text();
  expect(text).toContain('Malformed JSON');
  expect(text).not.toContain('unit');
});

it.each([
  'ai.quota_exhausted',
  'ai.token_budget_exhausted',
  'ai.workspace_token_budget_exhausted',
  'ai.daily_requests_exhausted',
  'ai.workspace_daily_requests_exhausted',
])('names the wait of %s in Retry-After, in whole seconds', async (code) => {
  const response = await fetch(`${base}/quota/${code}`);

  expect(response.status).toBe(429);
  expect(response.headers.get('retry-after')).toBe('91');
});
