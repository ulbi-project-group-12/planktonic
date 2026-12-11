// Team decisions (UL-377) against a real Postgres. Run with `pnpm test:integration`;
// `pnpm test` skips this directory.
//
// The key properties: a project member saves a message of a project channel as a decision and
// sees it in the project's list and by id, with title, description, author, date and the link
// to the source; a person outside the project sees no decisions; a DM, another project's
// channel, an unreadable or a deleted message cannot become a source; a deleted source keeps
// the decision.
import { randomUUID } from 'node:crypto';
import {
  DecisionResponseSchema,
  HttpErrorResponse,
  ListDecisionsResponseSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

async function createUser(name: string) {
  return stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name,
      email: `${randomUUID()}@users.invalid`,
      passwordHash: '!',
    },
  });
}

/** A workspace with project WEB (the seeded author is a member) and its PUBLIC channel. */
async function fixture() {
  const unique = randomUUID().replaceAll('-', '').slice(0, 12);
  const slug = `it-${unique}`;
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: { create: { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' } },
      projects: {
        create: [
          {
            key: 'WEB',
            name: 'Website',
            members: { create: { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' } },
          },
          {
            key: 'OPS',
            name: 'Operations',
            members: { create: { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' } },
          },
        ],
      },
    },
    include: { projects: { select: { id: true, key: true } } },
  });
  const web = workspace.projects.find((p) => p.key === 'WEB')!;
  const ops = workspace.projects.find((p) => p.key === 'OPS')!;
  const channel = await addChannel(workspace.id, web.id, 'PUBLIC', 'general');
  return { workspace, web, ops, channel };
}

async function addChannel(
  workspaceId: string,
  projectId: string | null,
  type: 'PUBLIC' | 'PRIVATE' | 'DM',
  name: string | null,
  memberIds: string[] = [],
) {
  return stand.prisma.channel.create({
    data: {
      type,
      name,
      workspaceId,
      projectId,
      createdById: DEFAULT_AUTHOR_ID,
      members: { create: memberIds.map((userId) => ({ userId, role: 'MEMBER' as const })) },
    },
  });
}

let seq = 0;
async function addMessage(channelId: string, body: string) {
  seq += 1;
  return stand.prisma.message.create({
    data: {
      channelId,
      authorId: DEFAULT_AUTHOR_ID,
      clientMsgId: randomUUID(),
      body,
      bodyText: body,
      seq,
    },
  });
}

async function addMember(workspaceId: string, projectId: string | null, userId: string) {
  await stand.prisma.workspaceMember.create({ data: { workspaceId, userId, role: 'MEMBER' } });
  if (projectId !== null) {
    await stand.prisma.projectMember.create({ data: { projectId, userId, role: 'MEMBER' } });
  }
}

async function request(
  method: 'GET' | 'POST',
  path: string,
  userId = DEFAULT_AUTHOR_ID,
  body?: unknown,
) {
  const app = stand.apps[0]!;
  return fetch(`${await app.getUrl()}/api${path}`, {
    method,
    headers: {
      authorization: await authorization(app, userId),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const saveDecision = (slug: string, body: unknown, userId?: string, key = 'WEB') =>
  request('POST', `/workspaces/${slug}/projects/${key}/decisions`, userId, body);
const listDecisions = (slug: string, userId?: string, key = 'WEB') =>
  request('GET', `/workspaces/${slug}/projects/${key}/decisions`, userId);
const getDecision = (slug: string, id: string, userId?: string, key = 'WEB') =>
  request('GET', `/workspaces/${slug}/projects/${key}/decisions/${id}`, userId);

async function errorCode(response: Response) {
  return HttpErrorResponse.parse(await response.json()).code;
}

describe('decisions (UL-377)', () => {
  it('saves a message as a decision and shows it in the list and by id', async () => {
    const { workspace, channel } = await fixture();
    const message = await addMessage(channel.id, 'Let us use PostgreSQL because of JSONB');

    const created = await saveDecision(workspace.slug, {
      title: '  Use PostgreSQL ',
      body: 'Transactions and JSONB; the team knows it.',
      sourceMessageId: message.id,
    });
    expect(created.status).toBe(201);
    const decision = DecisionResponseSchema.parse(await created.json());
    expect(decision).toMatchObject({
      projectKey: 'WEB',
      title: 'Use PostgreSQL',
      body: 'Transactions and JSONB; the team knows it.',
      status: 'ACCEPTED',
      author: { id: DEFAULT_AUTHOR_ID, name: 'test-user' },
      sourceMessage: {
        messageId: message.id,
        channelId: channel.id,
        deleted: false,
        channelReadable: true,
      },
    });

    const list = await listDecisions(workspace.slug);
    expect(list.status).toBe(200);
    expect(ListDecisionsResponseSchema.parse(await list.json())).toEqual([decision]);

    const one = await getDecision(workspace.slug, decision.id);
    expect(one.status).toBe(200);
    expect(DecisionResponseSchema.parse(await one.json())).toEqual(decision);
  });

  it('lists the newest decision first', async () => {
    const { workspace, channel } = await fixture();
    const first = await addMessage(channel.id, 'one');
    const second = await addMessage(channel.id, 'two');
    for (const [title, source] of [
      ['First', first],
      ['Second', second],
    ] as const) {
      const response = await saveDecision(workspace.slug, {
        title,
        body: 'why',
        sourceMessageId: source.id,
      });
      expect(response.status).toBe(201);
    }
    const list = ListDecisionsResponseSchema.parse(
      await (await listDecisions(workspace.slug)).json(),
    );
    expect(list.map((d) => d.title)).toEqual(['Second', 'First']);
  });

  it('hides decisions from people outside the project', async () => {
    const { workspace, web, channel } = await fixture();
    const message = await addMessage(channel.id, 'decided');
    const decision = DecisionResponseSchema.parse(
      await (
        await saveDecision(workspace.slug, {
          title: 'Decided',
          body: 'why',
          sourceMessageId: message.id,
        })
      ).json(),
    );

    // A workspace member outside the project does not see the project at all: 404.
    const outsider = await createUser('Outsider');
    await addMember(workspace.id, null, outsider.id);
    const outsiderList = await listDecisions(workspace.slug, outsider.id);
    expect(outsiderList.status).toBe(404);
    expect(await errorCode(outsiderList)).toBe('project.not_found');
    expect((await getDecision(workspace.slug, decision.id, outsider.id)).status).toBe(404);
    const outsiderSave = await saveDecision(
      workspace.slug,
      { title: 'Mine', body: 'why', sourceMessageId: message.id },
      outsider.id,
    );
    expect(outsiderSave.status).toBe(404);

    // A workspace admin sees the project card but not the team's decisions: 403.
    const admin = await createUser('Admin');
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: admin.id, role: 'ADMIN' },
    });
    const adminList = await listDecisions(workspace.slug, admin.id);
    expect(adminList.status).toBe(403);
    expect(await errorCode(adminList)).toBe('decision.read_forbidden');
    const adminGet = await getDecision(workspace.slug, decision.id, admin.id);
    expect(adminGet.status).toBe(403);

    // A stranger to the workspace gets the same 404 as for a missing project.
    const stranger = await createUser('Stranger');
    expect((await listDecisions(workspace.slug, stranger.id)).status).toBe(404);

    // A project member sees it.
    const member = await createUser('Member');
    await addMember(workspace.id, web.id, member.id);
    const memberList = ListDecisionsResponseSchema.parse(
      await (await listDecisions(workspace.slug, member.id)).json(),
    );
    expect(memberList.map((d) => d.id)).toEqual([decision.id]);
  });

  it('refuses a DM, another project, an unreadable, a deleted or an unknown source', async () => {
    const { workspace, web, ops } = await fixture();
    const peer = await createUser('Peer');
    await addMember(workspace.id, web.id, peer.id);
    const dm = await addChannel(workspace.id, null, 'DM', null, [DEFAULT_AUTHOR_ID, peer.id]);
    const opsChannel = await addChannel(workspace.id, ops.id, 'PUBLIC', 'ops');
    // A private channel of WEB that the author is not a member of.
    const secret = await addChannel(workspace.id, web.id, 'PRIVATE', 'secret', [peer.id]);
    const general = await addChannel(workspace.id, web.id, 'PUBLIC', 'general-2');
    const deleted = await addMessage(general.id, 'gone');
    await stand.prisma.message.update({
      where: { id: deleted.id },
      data: { deletedAt: new Date(), body: '', bodyText: '' },
    });

    const sources = [
      (await addMessage(dm.id, 'in a DM')).id,
      (await addMessage(opsChannel.id, 'in OPS')).id,
      (await addMessage(secret.id, 'in a private channel')).id,
      deleted.id,
      '019b0000-0000-7000-8000-000000000000',
    ];
    for (const sourceMessageId of sources) {
      const response = await saveDecision(workspace.slug, {
        title: 'Nope',
        body: 'why',
        sourceMessageId,
      });
      expect(response.status).toBe(403);
      expect(await errorCode(response)).toBe('decision.source_message_forbidden');
    }
    expect(await stand.prisma.decision.count()).toBe(0);
  });

  it('validates the fields', async () => {
    const { workspace, channel } = await fixture();
    const message = await addMessage(channel.id, 'x');
    const response = await saveDecision(workspace.slug, {
      title: ' ',
      body: '',
      sourceMessageId: message.id,
    });
    expect(response.status).toBe(400);
    const error = ValidationErrorResponse.parse(await response.json());
    expect(error.issues.map((issue) => issue.path).sort()).toEqual(['body', 'title']);
  });

  it('keeps the decision when the source message is deleted, as a tombstone link', async () => {
    const { workspace, channel } = await fixture();
    const message = await addMessage(channel.id, 'decided');
    const decision = DecisionResponseSchema.parse(
      await (
        await saveDecision(workspace.slug, {
          title: 'Decided',
          body: 'Context survives',
          sourceMessageId: message.id,
        })
      ).json(),
    );
    await stand.prisma.message.update({
      where: { id: message.id },
      data: { deletedAt: new Date(), body: '', bodyText: '' },
    });

    const after = DecisionResponseSchema.parse(
      await (await getDecision(workspace.slug, decision.id)).json(),
    );
    expect(after.body).toBe('Context survives');
    expect(after.sourceMessage).toEqual({
      messageId: message.id,
      channelId: channel.id,
      deleted: true,
      channelReadable: true,
    });
  });

  it('marks the source unreadable for a project member outside a private channel', async () => {
    const { workspace, web } = await fixture();
    const secret = await addChannel(workspace.id, web.id, 'PRIVATE', 'secret', [DEFAULT_AUTHOR_ID]);
    const message = await addMessage(secret.id, 'decided in private');
    const decision = DecisionResponseSchema.parse(
      await (
        await saveDecision(workspace.slug, {
          title: 'Decided',
          body: 'why',
          sourceMessageId: message.id,
        })
      ).json(),
    );
    const member = await createUser('Member');
    await addMember(workspace.id, web.id, member.id);

    const seen = DecisionResponseSchema.parse(
      await (await getDecision(workspace.slug, decision.id, member.id)).json(),
    );
    expect(seen.sourceMessage?.channelReadable).toBe(false);
  });

  it('answers 404 for a decision of another project or an unknown id', async () => {
    const { workspace, channel } = await fixture();
    const message = await addMessage(channel.id, 'decided');
    const decision = DecisionResponseSchema.parse(
      await (
        await saveDecision(workspace.slug, {
          title: 'Decided',
          body: 'why',
          sourceMessageId: message.id,
        })
      ).json(),
    );
    const elsewhere = await getDecision(workspace.slug, decision.id, DEFAULT_AUTHOR_ID, 'OPS');
    expect(elsewhere.status).toBe(404);
    expect(await errorCode(elsewhere)).toBe('decision.not_found');
    expect((await getDecision(workspace.slug, randomUUID())).status).toBe(404);
  });
});
