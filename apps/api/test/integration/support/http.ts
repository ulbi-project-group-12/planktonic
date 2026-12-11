// REST and data helpers shared by the integration specs.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import type { Env } from '../../../src/core/config/env.js';
import type { PrismaClient } from '../../../src/generated/prisma/client.js';
import { SessionRepository } from '../../../src/modules/auth/session/session.repository.js';
import { DEFAULT_AUTHOR_ID } from '../../../src/modules/messages/default-author.js';

/**
 * A fresh session and its access token for an active fixture user, defaulting to the one seeded
 * by resetData: what a signed-in client holds. The socket handshake takes it as it is.
 */
export async function accessToken(app: INestApplication, userId = DEFAULT_AUTHOR_ID) {
  const sessionId = randomUUID();
  await app.get(SessionRepository).create({
    id: sessionId,
    userId,
    browser: null,
    os: null,
    refreshTokenHash: 'integration-test',
    expiresAt: new Date(Date.now() + 15 * 60 * 1000),
  });
  const secret = app.get(ConfigService<Env, true>).get('JWT_ACCESS_SECRET', { infer: true });
  return app.get(JwtService).sign({ sub: userId, sid: sessionId }, { secret, expiresIn: '15m' });
}

/** The `Authorization` header of a REST request by that user. */
export async function authorization(app: INestApplication, userId = DEFAULT_AUTHOR_ID) {
  return `Bearer ${await accessToken(app, userId)}`;
}

/**
 * A new PUBLIC channel in its own workspace and project, with the seeded author as a project
 * member (he can read and post). The stand's reset removes it before the next test.
 */
export async function createChannel(prisma: PrismaClient): Promise<string> {
  const unique = randomUUID();
  const workspace = await prisma.workspace.create({
    data: {
      name: `it-${unique}`,
      slug: `it-${unique}`,
      members: { create: { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' } },
      projects: {
        create: {
          key: 'IT',
          name: `it-${unique}`,
          members: { create: { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' } },
        },
      },
    },
    include: { projects: { select: { id: true } } },
  });
  const channel = await prisma.channel.create({
    data: {
      type: 'PUBLIC',
      name: `it-${unique}`,
      createdById: DEFAULT_AUTHOR_ID,
      workspaceId: workspace.id,
      projectId: workspace.projects[0]!.id,
    },
  });
  return channel.id;
}

/** `POST /api/channels/:id/messages` with a fresh idempotency key unless one is given. */
export async function postMessage(
  app: INestApplication,
  channelId: string,
  body: string,
  clientMsgId: string = randomUUIDv7(),
  userId = DEFAULT_AUTHOR_ID,
): Promise<Response> {
  return fetch(`${await app.getUrl()}/api/channels/${channelId}/messages`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: await authorization(app, userId),
    },
    body: JSON.stringify({ clientMsgId, body }),
  });
}

/**
 * `GET /api/channels/:id/messages`, with an optional query such as `{ afterSeq: '41' }`. Keys whose
 * value is `undefined` are left out.
 */
export async function getMessages(
  app: INestApplication,
  channelId: string,
  query: Readonly<Record<string, string | undefined>> = {},
): Promise<Response> {
  const entries = Object.entries(query).filter(
    (entry): entry is [string, string] => entry[1] !== undefined,
  );
  const search = new URLSearchParams(entries).toString();
  const suffix = search === '' ? '' : `?${search}`;
  return fetch(`${await app.getUrl()}/api/channels/${channelId}/messages${suffix}`, {
    headers: { authorization: await authorization(app) },
  });
}

/** `PATCH /api/channels/:id/messages/:messageId` as `userId` (default: the seeded author). */
export async function patchMessage(
  app: INestApplication,
  channelId: string,
  messageId: string,
  body: string,
  version: number,
  userId = DEFAULT_AUTHOR_ID,
): Promise<Response> {
  return fetch(`${await app.getUrl()}/api/channels/${channelId}/messages/${messageId}`, {
    method: 'PATCH',
    headers: {
      'content-type': 'application/json',
      authorization: await authorization(app, userId),
    },
    body: JSON.stringify({ body, version }),
  });
}

export async function deleteMessage(
  app: INestApplication,
  channelId: string,
  messageId: string,
  userId = DEFAULT_AUTHOR_ID,
): Promise<Response> {
  return fetch(`${await app.getUrl()}/api/channels/${channelId}/messages/${messageId}`, {
    method: 'DELETE',
    headers: {
      authorization: await authorization(app, userId),
    },
  });
}

/** `POST /api/channels/:id/messages/:rootId/replies` (UL-242), a fresh key unless one is given. */
export async function postReply(
  app: INestApplication,
  channelId: string,
  rootId: string,
  body: string,
  clientMsgId: string = randomUUIDv7(),
  userId = DEFAULT_AUTHOR_ID,
): Promise<Response> {
  return fetch(`${await app.getUrl()}/api/channels/${channelId}/messages/${rootId}/replies`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: await authorization(app, userId),
    },
    body: JSON.stringify({ clientMsgId, body }),
  });
}

/** `GET /api/channels/:id/messages/:rootId/replies` (UL-242) with an optional query, as `userId`. */
export async function getThread(
  app: INestApplication,
  channelId: string,
  rootId: string,
  query: Readonly<Record<string, string>> = {},
  userId = DEFAULT_AUTHOR_ID,
): Promise<Response> {
  const search = new URLSearchParams(query).toString();
  const suffix = search === '' ? '' : `?${search}`;
  return fetch(
    `${await app.getUrl()}/api/channels/${channelId}/messages/${rootId}/replies${suffix}`,
    {
      headers: { authorization: await authorization(app, userId) },
    },
  );
}

/** `PATCH /api/channels/:id/messages/:rootId/replies/:replyId` (UL-242) as `userId`. */
export async function patchReply(
  app: INestApplication,
  channelId: string,
  rootId: string,
  replyId: string,
  body: string,
  version: number,
  userId = DEFAULT_AUTHOR_ID,
): Promise<Response> {
  return fetch(
    `${await app.getUrl()}/api/channels/${channelId}/messages/${rootId}/replies/${replyId}`,
    {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        authorization: await authorization(app, userId),
      },
      body: JSON.stringify({ body, version }),
    },
  );
}

/** `DELETE /api/channels/:id/messages/:rootId/replies/:replyId` (UL-242) as `userId`. */
export async function deleteReply(
  app: INestApplication,
  channelId: string,
  rootId: string,
  replyId: string,
  userId = DEFAULT_AUTHOR_ID,
): Promise<Response> {
  return fetch(
    `${await app.getUrl()}/api/channels/${channelId}/messages/${rootId}/replies/${replyId}`,
    { method: 'DELETE', headers: { authorization: await authorization(app, userId) } },
  );
}

/**
 * Opens Admin Mode (UL-544) for the session behind an `Authorization` header, as a correct
 * `POST /api/admin/mode` would: for specs about platform routes, not about entering the mode.
 */
export async function openAdminMode(
  prisma: PrismaClient,
  authorizationHeader: string,
  until = new Date(Date.now() + 60 * 60 * 1000),
): Promise<string> {
  const payload = authorizationHeader.split('.')[1] ?? '';
  const { sid } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sid: string };
  await prisma.session.update({ where: { id: sid }, data: { adminModeUntil: until } });
  return sid;
}
