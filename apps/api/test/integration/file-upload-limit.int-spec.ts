// UL-418: upload links are limited per user through the shared guard of UL-417, with the same
// 429 as a message send. The limit is lowered here so that no test asks for 60 links.
// Run with `pnpm test:integration`.
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FileResponse, RateLimitedResponse, UploadUrlResponse } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import type { Env } from '../../src/core/config/env.js';
import { RATE_LIMIT_POLICIES } from '../../src/core/rate-limit/rate-limit.policies.js';
import { s3SettingsFrom } from '../../src/core/storage/storage.service.js';
import { authorization, createChannel, postMessage } from './support/http.js';
import { useStand } from './support/stand.js';
import { ensureBucket } from './support/storage.js';

const WINDOW_MS = 60_000;
const LIMIT = 3;

const stand = useStand({
  instances: ['test-api-1', 'test-api-2'],
  realtime: false,
  rateLimits: { ...RATE_LIMIT_POLICIES, upload: [{ limit: LIMIT, windowMs: WINDOW_MS }] },
});
const { apps } = stand;

async function uploadUrl(
  app: INestApplication,
  channelId: string,
  userId?: string,
  signedIn = true,
): Promise<Response> {
  return fetch(`${await app.getUrl()}/api/files/upload-url`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(signedIn ? { authorization: await authorization(app, userId) } : {}),
    },
    body: JSON.stringify({ channelId, name: 'note.txt', size: 5, mime: 'text/plain' }),
  });
}

/** Spends the whole limit of a user, alternating the instances; the links issued. */
async function spendLimit(channelId: string): Promise<UploadUrlResponse[]> {
  const issued: UploadUrlResponse[] = [];
  for (let i = 0; i < LIMIT; i += 1) {
    const response = await uploadUrl(apps[i % 2]!, channelId);
    expect(response.status).toBe(201);
    issued.push(UploadUrlResponse.parse(await response.json()));
  }
  return issued;
}

/** Another member of the channel's workspace and project. */
async function addMember(channelId: string): Promise<string> {
  const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
  const user = await stand.prisma.user.create({
    data: {
      name: 'other',
      email: `other-${randomUUID()}@users.invalid`,
      passwordHash: '!',
      emailVerifiedAt: new Date(),
    },
  });
  await stand.prisma.workspaceMember.create({
    data: { userId: user.id, workspaceId: channel.workspaceId, role: 'MEMBER' },
  });
  await stand.prisma.projectMember.create({
    data: { userId: user.id, projectId: channel.projectId!, role: 'MEMBER' },
  });
  return user.id;
}

describe('upload-url limit across two instances', () => {
  it('refuses the request over the limit and makes no file for it', async () => {
    const channelId = await createChannel(stand.prisma);
    const started = Date.now();
    await spendLimit(channelId);

    const refused = await uploadUrl(apps[1]!, channelId);
    // A fixed window opens at the first hit: past it a 201 here would be a slow CI, not a bug.
    expect(Date.now() - started, 'the requests took longer than the window').toBeLessThan(
      WINDOW_MS,
    );

    expect(refused.status).toBe(429);
    const body = RateLimitedResponse.parse(await refused.json());
    expect(body.code).toBe('request.rate_limited');
    expect(body.retryAfterMs).toBeLessThanOrEqual(WINDOW_MS);
    expect(refused.headers.get('retry-after')).toBe(String(Math.ceil(body.retryAfterMs / 1000)));
    // No row, so no link either: the guard answers before the handler.
    expect(await stand.prisma.file.count()).toBe(LIMIT);
  });

  it('counts per user: another member still gets a link', async () => {
    const channelId = await createChannel(stand.prisma);
    const other = await addMember(channelId);
    await spendLimit(channelId);
    expect((await uploadUrl(apps[0]!, channelId)).status).toBe(429);

    expect((await uploadUrl(apps[0]!, channelId, other)).status).toBe(201);
  });

  it('lets a refused user finish an upload and send a message', async () => {
    await ensureBucket(s3SettingsFrom(apps[0]!.get(ConfigService<Env, true>)));
    const channelId = await createChannel(stand.prisma);
    const [issued] = await spendLimit(channelId);
    expect((await uploadUrl(apps[0]!, channelId)).status).toBe(429);

    const put = await fetch(issued!.uploadUrl, {
      method: 'PUT',
      headers: issued!.uploadHeaders,
      body: 'hello',
    });
    expect(put.status).toBe(200);
    const done = await fetch(`${await apps[1]!.getUrl()}/api/files/${issued!.file.id}/complete`, {
      method: 'POST',
      headers: { authorization: await authorization(apps[1]!) },
    });
    expect(done.status).toBe(200);
    expect(FileResponse.parse(await done.json()).status).toBe('READY');
    expect((await postMessage(apps[0]!, channelId, 'still talking')).status).toBe(201);
  });

  it('answers 401 to an anonymous request and counts nothing for it', async () => {
    const channelId = await createChannel(stand.prisma);
    expect((await uploadUrl(apps[0]!, channelId, undefined, false)).status).toBe(401);
    expect(await stand.redis.keys('ratelimit:user:upload:*')).toEqual([]);

    await spendLimit(channelId);
    // The same pattern finds the counter once a signed-in request was counted.
    expect(await stand.redis.keys('ratelimit:user:upload:*')).toHaveLength(1);
  });
});
