// Fixtures and requests shared by the message search specs (UL-363, UL-369).
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import { expect } from 'vitest';
import {
  MessageResponse,
  type SearchMessagesResponse,
  SearchMessagesResponseSchema,
} from '@app/contracts';
import { DEFAULT_AUTHOR_ID } from '../../../src/modules/messages/default-author.js';
import { authorization, createChannel, postMessage } from './http.js';
import type { Stand } from './stand.js';

/** Query parameters of a search request; an array is sent as the parameter repeated. */
export type SearchParams = Readonly<Record<string, string | readonly string[]>>;

function toSearchParams(query: SearchParams): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    for (const item of typeof value === 'string' ? [value] : value) params.append(key, item);
  }
  return params;
}

export interface SearchFixture {
  slug: string;
  workspaceId: string;
  projectId: string;
  publicChannelId: string;
}

/** The search helpers bound to a spec's stand. */
export function searchHelpers(stand: Stand) {
  /** A workspace with one project and one PUBLIC channel; the seeded author is in all three. */
  async function fixture(): Promise<SearchFixture> {
    const publicChannelId = await createChannel(stand.prisma);
    const channel = await stand.prisma.channel.findUniqueOrThrow({
      where: { id: publicChannelId },
      include: { workspace: { select: { slug: true } } },
    });
    return {
      slug: channel.workspace.slug,
      workspaceId: channel.workspaceId,
      projectId: channel.projectId!,
      publicChannelId,
    };
  }

  /** A user who is an active member of the workspace and, unless told otherwise, its project. */
  async function member(f: SearchFixture, { project = true } = {}): Promise<string> {
    const id = randomUUIDv7();
    await stand.prisma.user.create({
      data: {
        id,
        name: `it-${id}`,
        email: `it-${id}@users.invalid`,
        passwordHash: '!',
        emailVerifiedAt: new Date(),
      },
    });
    await stand.prisma.workspaceMember.create({
      data: { userId: id, workspaceId: f.workspaceId, role: 'MEMBER' },
    });
    if (project) {
      await stand.prisma.projectMember.create({
        data: { userId: id, projectId: f.projectId, role: 'MEMBER' },
      });
    }
    return id;
  }

  /** A PRIVATE channel of the fixture's project with the given members (the author always). */
  async function privateChannel(f: SearchFixture, memberIds: string[] = []): Promise<string> {
    const channel = await stand.prisma.channel.create({
      data: {
        type: 'PRIVATE',
        name: `it-private-${randomUUID()}`,
        createdById: DEFAULT_AUTHOR_ID,
        workspaceId: f.workspaceId,
        projectId: f.projectId,
        members: {
          create: [DEFAULT_AUTHOR_ID, ...memberIds].map((userId) => ({
            userId,
            role: userId === DEFAULT_AUTHOR_ID ? 'ADMIN' : 'MEMBER',
          })),
        },
      },
    });
    return channel.id;
  }

  /**
   * A DM or GROUP conversation of the workspace, outside any project, between the author and
   * `memberIds` (one peer for a DM).
   */
  async function conversation(
    f: SearchFixture,
    type: 'DM' | 'GROUP',
    memberIds: string[],
  ): Promise<string> {
    const participants = [DEFAULT_AUTHOR_ID, ...memberIds];
    const channel = await stand.prisma.channel.create({
      data: {
        type,
        workspaceId: f.workspaceId,
        createdById: DEFAULT_AUTHOR_ID,
        dmKey: type === 'DM' ? `${f.workspaceId}:${[...participants].sort().join(':')}` : null,
        members: { create: participants.map((userId) => ({ userId, role: 'MEMBER' as const })) },
      },
    });
    return channel.id;
  }

  async function send(channelId: string, body: string): Promise<MessageResponse> {
    const response = await postMessage(stand.apps[0]!, channelId, body);
    expect(response.status).toBe(201);
    return MessageResponse.parse(await response.json());
  }

  /** A search as `userId`, or with a ready `Authorization` header (an impersonation session). */
  async function searchRaw(
    slug: string,
    query: SearchParams,
    userId = DEFAULT_AUTHOR_ID,
    header?: string,
  ): Promise<Response> {
    const app = stand.apps[0]!;
    return fetch(
      `${await app.getUrl()}/api/workspaces/${slug}/search/messages?${toSearchParams(query).toString()}`,
      {
        headers: { authorization: header ?? (await authorization(app, userId)) },
      },
    );
  }

  async function search(
    slug: string,
    q: string,
    userId = DEFAULT_AUTHOR_ID,
    extra: SearchParams = {},
  ): Promise<SearchMessagesResponse> {
    const response = await searchRaw(slug, { q, ...extra }, userId);
    expect(response.status).toBe(200);
    return SearchMessagesResponseSchema.parse(await response.json());
  }

  async function foundIds(slug: string, q: string, userId = DEFAULT_AUTHOR_ID): Promise<string[]> {
    return (await search(slug, q, userId)).items.map((hit) => hit.id);
  }

  return { fixture, member, privateChannel, conversation, send, searchRaw, search, foundIds };
}
