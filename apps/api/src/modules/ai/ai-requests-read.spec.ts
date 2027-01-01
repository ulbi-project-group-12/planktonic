// UL-399: what one read of a stored answer asks the database, with the real service, access rules
// and repositories over a Prisma that only counts and answers. The SQL itself is checked in
// test/integration/ai-stored-citations.int-spec.ts.
import { describe, expect, it } from 'vitest';
import type { AiSourceType } from '@app/contracts';
import { AccessRepository } from '../../core/access/access.repository.js';
import { AccessService } from '../../core/access/access.service.js';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import { AiCitationAccess } from './ai-citation-access.js';
import { AiRequestsRepository } from './ai-requests.repository.js';
import { AiRequestsService } from './ai-requests.service.js';
import { AiScopeAccess } from './ai-scope-access.js';
import { AiSourcesRepository } from './ai-sources.repository.js';
import { storedCitation } from './sources/ai-citations.js';

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const PLACES = 5;
const place = (n: number) => id(900 + (n % PLACES));
const places = Array.from({ length: PLACES }, (_, n) => place(n));

interface Ids {
  where: { id: { in: string[] } };
}

/** An answer that cites `count` sources of each type, in five channels and five projects. */
function setup(count: number, status = 'DONE') {
  const queries: string[] = [];
  /** Runs once the cited messages were read. */
  const hooks: { onMessages?: () => void } = {};
  let channels = places;
  const answer = <T>(name: string, value: () => T) => {
    queries.push(name);
    return Promise.resolve(value());
  };
  const types: AiSourceType[] = ['MESSAGE', 'STANDUP_ANSWER', 'TASK', 'DECISION'];
  const citations = types.flatMap((type, t) =>
    Array.from({ length: count }, (_, n) =>
      storedCitation(t * count + n + 1, { type, id: id(t * 100 + n) }),
    ),
  );
  const row = {
    ...{ id: id(1), userId: 'u', workspaceId: 'w', kind: 'QA', question: 'Why?', status },
    ...{ projectId: null, channelId: null, rootMessageId: null, errorCode: null },
    ...{ createdAt: new Date(), startedAt: null, finishedAt: null, priority: 1 },
    scope: { type: 'WORKSPACE', workspaceSlug: 'team' },
    result: {
      answer: { text: 'So [1].', sufficient: true, citations },
      readScope: { channelIds: places, projectIds: places },
    },
  };
  const workspace = { slug: 'team' };
  const inProject = ({ where }: Ids) =>
    where.id.in.map((sourceId, n) => ({
      ...{ id: sourceId, projectId: place(n), number: n + 1, title: 'title' },
      project: { key: 'WEB', workspace },
    }));
  const prisma = {
    aiRequest: { findFirst: () => answer('request', () => row) },
    workspaceMember: { findUnique: () => answer('role', () => ({ role: 'MEMBER' })) },
    projectMember: {
      findMany: () => answer('projects', () => places.map((projectId) => ({ projectId }))),
    },
    $queryRaw: () => answer('channels', () => channels.map((channelId) => ({ id: channelId }))),
    message: {
      findMany: async ({ where }: Ids) => {
        const rows = await answer('messages', () =>
          where.id.in.map((sourceId, n) => ({
            ...{ id: sourceId, channelId: place(n), parentId: null, deletedAt: null },
            ...{ kind: 'USER', bodyText: 'words', forwardedFromId: null, forwardedBody: null },
            channel: { workspace },
          })),
        );
        hooks.onMessages?.();
        return rows;
      },
    },
    task: { findMany: (args: Ids) => answer('tasks', () => inProject(args)) },
    decision: { findMany: (args: Ids) => answer('decisions', () => inProject(args)) },
  } as unknown as PrismaService;

  const requests = new AiRequestsRepository(prisma);
  const parts = [
    requests,
    new AiScopeAccess(requests, new AccessService(new AccessRepository(prisma))),
    ...Array.from({ length: 6 }, () => undefined),
    new AiCitationAccess(new AiSourcesRepository(prisma)),
    undefined,
    undefined,
  ] as unknown as ConstructorParameters<typeof AiRequestsService>;
  const service = new AiRequestsService(...parts);
  return {
    queries,
    hooks,
    leaveAChannel: () => {
      channels = places.slice(1);
    },
    read: () => service.getRequest(id(1), 'u'),
  };
}

describe('AiRequestsService.getRequest of a stored answer (UL-399)', () => {
  it('asks the same few queries for one source of each type and for twenty', async () => {
    const [one, many] = [setup(1), setup(20)];
    expect((await one.read()).result?.citations).toHaveLength(4);
    const states = (await many.read()).result?.citations.map(({ state }) => state);

    expect(states).toEqual(Array.from({ length: 80 }, () => 'AVAILABLE'));
    expect(many.queries).toEqual(one.queries);
    // The request, its sources, and every right after them.
    const [request, ...rest] = many.queries;
    expect(request).toBe('request');
    expect(rest.slice(0, 3).toSorted()).toEqual(['decisions', 'messages', 'tasks']);
    expect(rest.slice(3).toSorted()).toEqual(['channels', 'projects', 'role', 'role', 'role']);
  });

  it('hides everything when a channel is lost while the sources are read', async () => {
    const { read, hooks, leaveAChannel } = setup(3);
    hooks.onMessages = leaveAChannel;
    expect(await read()).toMatchObject({ status: 'DONE', result: null });
  });

  it.each(['RUNNING', 'ERROR', 'CANCELLED'])('reads no source of a %s request', async (status) => {
    const { read, queries } = setup(1, status);
    expect((await read()).result).toBeNull();
    expect(queries).toEqual(['request']);
  });
});
