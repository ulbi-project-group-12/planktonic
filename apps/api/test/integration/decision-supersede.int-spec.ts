// Replacing a decision (UL-379) against a real Postgres. Run with `pnpm test:integration`;
// `pnpm test` skips this directory.
//
// The key property: of two simultaneous replacements of one decision exactly one wins, the other
// gets a 409 and writes nothing. Then: only a current decision of this very project can be
// replaced, by a person who is its member at the moment of the write.
import { randomUUID } from 'node:crypto';
import {
  DECISION_SUPERSEDE_REASON_MAX_LENGTH,
  DecisionResponseSchema,
  HttpErrorResponse,
  ListDecisionsResponseSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { PrismaPg } from '@prisma/adapter-pg';
import { describe, expect, it, onTestFinished } from 'vitest';
import type { OutboxService } from '../../src/core/outbox/outbox.service.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { PrismaClient } from '../../src/generated/prisma/client.js';
import { DecisionsRepository } from '../../src/modules/decisions/decisions.repository.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';
import { LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

const INPUT = { title: 'Use MySQL', body: 'The new context.', reason: 'The licence changed' };

/** A workspace where the seeded author is a member of projects WEB and OPS. */
async function fixture() {
  const slug = `it-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const project = (key: string) => ({
    key,
    name: key,
    members: { create: { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' as const } },
  });
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: { create: { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' } },
      projects: { create: [project('WEB'), project('OPS')] },
    },
    include: { projects: { select: { id: true, key: true } } },
  });
  return { workspace, web: workspace.projects.find((p) => p.key === 'WEB')! };
}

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

/** A person in the workspace and, with a project id, in the project. */
async function addPerson(
  workspaceId: string,
  projectId: string | null,
  role: 'MEMBER' | 'ADMIN' = 'MEMBER',
) {
  const user = await createUser('Person');
  await stand.prisma.workspaceMember.create({ data: { workspaceId, userId: user.id, role } });
  if (projectId !== null) {
    await stand.prisma.projectMember.create({
      data: { projectId, userId: user.id, role: 'MEMBER' },
    });
  }
  return user;
}

/** A decision as the api before UL-379 wrote it: neither supersede column is mentioned. */
function addDecision(projectId: string, sourceMessageId?: string) {
  return stand.prisma.decision.create({
    data: {
      projectId,
      title: 'Use PostgreSQL',
      body: 'why',
      authorId: DEFAULT_AUTHOR_ID,
      sourceMessageId,
    },
  });
}

async function request(method: 'GET' | 'POST', path: string, userId: string, body?: unknown) {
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

const supersede = (
  slug: string,
  id: string,
  {
    userId = DEFAULT_AUTHOR_ID,
    key = 'WEB',
    body = INPUT,
  }: { userId?: string; key?: string; body?: unknown } = {},
) => request('POST', `/workspaces/${slug}/projects/${key}/decisions/${id}/supersede`, userId, body);

async function read(slug: string, id: string, userId = DEFAULT_AUTHOR_ID) {
  const response = await request('GET', `/workspaces/${slug}/projects/WEB/decisions/${id}`, userId);
  expect(response.status).toBe(200);
  return DecisionResponseSchema.parse(await response.json());
}

async function list(slug: string) {
  const response = await request(
    'GET',
    `/workspaces/${slug}/projects/WEB/decisions`,
    DEFAULT_AUTHOR_ID,
  );
  expect(response.status).toBe(200);
  return ListDecisionsResponseSchema.parse(await response.json());
}

async function expectRefused(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(HttpErrorResponse.parse(await response.json()).code).toBe(code);
}

/** Nothing was written: the decision is still current and nothing replaces it. */
async function expectUntouched(decisionId: string) {
  const row = await stand.prisma.decision.findUniqueOrThrow({
    where: { id: decisionId },
    include: { supersededBy: true },
  });
  expect(row.status).toBe('ACCEPTED');
  expect(row.supersededBy).toBeNull();
}

/**
 * A client that runs `between` once, right after its first read of `decisions` and before Prisma
 * asks for the relations of the rows.
 */
function clientPausedAfterFirstRead(between: () => Promise<void>) {
  let pending = true;
  type Connection = Awaited<ReturnType<PrismaPg['connect']>>;
  const pausing = <T extends Pick<Connection, 'queryRaw'>>(connection: T): T => {
    const queryRaw = connection.queryRaw.bind(connection);
    connection.queryRaw = async (query) => {
      const result = await queryRaw(query);
      if (pending && query.sql.includes('"decisions"')) {
        pending = false;
        await between();
      }
      return result;
    };
    return connection;
  };
  class PausingPg extends PrismaPg {
    override async connect() {
      const connection = pausing(await super.connect());
      const startTransaction = connection.startTransaction.bind(connection);
      connection.startTransaction = async (level) => pausing(await startTransaction(level));
      return connection;
    }
  }
  const client = new PrismaClient({
    adapter: new PausingPg({ connectionString: process.env.DATABASE_URL }),
  });
  onTestFinished(() => client.$disconnect());
  return client;
}

describe('replacing a decision (UL-379)', () => {
  it('lets exactly one of two simultaneous replacements win', async () => {
    const { workspace, web } = await fixture();
    const colleague = await addPerson(workspace.id, web.id);

    for (let round = 0; round < 8; round += 1) {
      const decision = await addDecision(web.id);
      const responses = await Promise.all([
        supersede(workspace.slug, decision.id, { body: { ...INPUT, title: 'First' } }),
        supersede(workspace.slug, decision.id, {
          userId: colleague.id,
          body: { ...INPUT, title: 'Second' },
        }),
      ]);

      expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
      const winner = responses.find((response) => response.status === 201)!;
      const loser = responses.find((response) => response.status === 409)!;
      const created = DecisionResponseSchema.parse(await winner.json());
      await expectRefused(loser, 409, 'decision.already_superseded');

      const replacements = await stand.prisma.decision.findMany({
        where: { supersedesId: decision.id },
      });
      expect(replacements.map((row) => row.id)).toEqual([created.id]);
      const old = await stand.prisma.decision.findUniqueOrThrow({ where: { id: decision.id } });
      expect(old.status).toBe('SUPERSEDED');
      // The loser left no stray decision behind either.
      expect(await stand.prisma.decision.count({ where: { projectId: web.id } })).toBe(
        2 * (round + 1),
      );
    }
  });

  it('makes a replacement wait for the one under way and then refuses it', async () => {
    const { workspace, web } = await fixture();
    const decision = await addDecision(web.id);

    let second: Promise<Response> | undefined;
    await stand.prisma.$transaction(
      async (tx) => {
        // The first replacement, paused after it locked the row and before it commits. It writes
        // the status only, so the refusal below can come from the row lock alone and not from
        // the unique index.
        const [holder] = await tx.$queryRaw<{ pid: number }[]>`
          SELECT pg_backend_pid() AS pid FROM decisions
          WHERE id = ${decision.id}::uuid FOR UPDATE
        `;
        second = supersede(workspace.slug, decision.id);
        await waitFor(async () => {
          const [blocked] = await stand.prisma.$queryRaw<{ waiting: boolean }[]>`
            SELECT EXISTS (
              SELECT 1 FROM pg_stat_activity
              WHERE ${holder!.pid}::int = ANY(pg_blocking_pids(pid))
            ) AS waiting
          `;
          expect(blocked?.waiting).toBe(true);
        });
        await tx.decision.update({ where: { id: decision.id }, data: { status: 'SUPERSEDED' } });
      },
      { timeout: LOCK_HOLD_TIMEOUT_MS },
    );

    await expectRefused(await second!, 409, 'decision.already_superseded');
    expect(await stand.prisma.decision.count({ where: { projectId: web.id } })).toBe(1);
  });

  it('cannot store a second replacement, a reasonless one or a self-replacement', async () => {
    const { web } = await fixture();
    const decision = await addDecision(web.id);
    const data = {
      projectId: web.id,
      title: 'New',
      body: 'why',
      authorId: DEFAULT_AUTHOR_ID,
      supersedesId: decision.id,
      supersedeReason: 'because',
    };
    await expect(
      stand.prisma.decision.create({ data: { ...data, supersedeReason: null } }),
    ).rejects.toThrow('decisions_supersede_pair_check');
    await expect(
      stand.prisma.decision.create({ data: { ...data, supersedesId: null } }),
    ).rejects.toThrow('decisions_supersede_pair_check');
    await expect(
      stand.prisma.decision.update({
        where: { id: decision.id },
        data: { supersedesId: decision.id, supersedeReason: 'loop' },
      }),
    ).rejects.toThrow('decisions_supersede_not_self_check');

    await stand.prisma.decision.create({ data });
    await expect(stand.prisma.decision.create({ data })).rejects.toMatchObject({ code: 'P2002' });
  });

  it('answers 409 when only the unique index notices the first replacement', async () => {
    const { workspace, web } = await fixture();
    const decision = await addDecision(web.id);
    // A replacement that left the old status behind: the row lock and the status let it through.
    await stand.prisma.decision.create({
      data: {
        projectId: web.id,
        title: 'New',
        body: 'why',
        authorId: DEFAULT_AUTHOR_ID,
        supersedesId: decision.id,
        supersedeReason: 'because',
      },
    });

    await expectRefused(
      await supersede(workspace.slug, decision.id),
      409,
      'decision.already_superseded',
    );
    expect(await stand.prisma.decision.count({ where: { projectId: web.id } })).toBe(2);
  });

  it('reads the status and the replacement from one snapshot', async () => {
    const { workspace, web } = await fixture();
    /** Reads a new decision while it is being replaced, between the two queries of the read. */
    const readDuringReplacement = async <T>(
      readIt: (client: PrismaClient, decisionId: string) => Promise<T>,
    ) => {
      const decision = await addDecision(web.id);
      let status: number | undefined;
      const client = clientPausedAfterFirstRead(async () => {
        status = (await supersede(workspace.slug, decision.id)).status;
      });
      const seen = await readIt(client, decision.id);
      expect(status).toBe(201);
      return seen;
    };
    const repository = (client: PrismaClient) =>
      // Reads only, so no outbox.
      new DecisionsRepository(client as unknown as PrismaService, {} as OutboxService);

    // The control: a plain read is torn exactly here, so the pause does hit the gap.
    const torn = await readDuringReplacement((client, id) =>
      client.decision.findFirst({ where: { id }, include: { supersededBy: true } }),
    );
    expect(torn?.status).toBe('ACCEPTED');
    expect(torn?.supersededBy).not.toBeNull();

    const one = await readDuringReplacement((client, id) =>
      repository(client).findById(web.id, id),
    );
    expect(one).toMatchObject({ status: 'ACCEPTED', supersededBy: null });

    const listed = await readDuringReplacement(async (client, id) =>
      (await repository(client).listByProject(web.id)).find((row) => row.id === id),
    );
    expect(listed).toMatchObject({ status: 'ACCEPTED', supersededBy: null });
  });

  it('builds a chain of three that reads the same in the list and by id', async () => {
    const { workspace, web } = await fixture();
    const a = await addDecision(web.id);
    // A decision that replaces nothing reads back with the three fields empty.
    expect(await read(workspace.slug, a.id)).toMatchObject({
      supersedes: null,
      supersedeReason: null,
      supersededBy: null,
    });

    const colleague = await addPerson(workspace.id, web.id);
    const first = await supersede(workspace.slug, a.id, {
      userId: colleague.id,
      body: { title: ' B ', body: ' b ', reason: ' a is wrong ' },
    });
    expect(first.status).toBe(201);
    const b = DecisionResponseSchema.parse(await first.json());
    expect(b).toMatchObject({
      title: 'B',
      body: 'b',
      status: 'ACCEPTED',
      author: { id: colleague.id },
      sourceMessage: null,
      sourceThread: null,
      supersedes: { id: a.id, title: 'Use PostgreSQL' },
      supersedeReason: 'a is wrong',
      supersededBy: null,
    });
    const second = await supersede(workspace.slug, b.id, {
      body: { title: 'C', body: 'c', reason: 'b is wrong' },
    });
    const c = DecisionResponseSchema.parse(await second.json());

    // The middle of the chain is closed for good.
    await expectRefused(await supersede(workspace.slug, a.id), 409, 'decision.already_superseded');
    await expectRefused(await supersede(workspace.slug, b.id), 409, 'decision.already_superseded');

    const all = await list(workspace.slug);
    expect(
      all.map((d) => [d.title, d.status, d.supersedes?.id, d.supersedeReason, d.supersededBy?.id]),
    ).toEqual([
      ['C', 'ACCEPTED', b.id, 'b is wrong', undefined],
      ['B', 'SUPERSEDED', a.id, 'a is wrong', c.id],
      ['Use PostgreSQL', 'SUPERSEDED', undefined, null, b.id],
    ]);
    for (const decision of all) {
      expect(await read(workspace.slug, decision.id)).toEqual(decision);
    }
  });

  it('does not find a decision of another project or workspace, or an unknown one', async () => {
    const here = await fixture();
    const elsewhere = await fixture();
    const web = await addDecision(here.web.id);
    const foreign = await addDecision(elsewhere.web.id);

    await expectRefused(
      await supersede(here.workspace.slug, web.id, { key: 'OPS' }),
      404,
      'decision.not_found',
    );
    await expectRefused(
      await supersede(here.workspace.slug, foreign.id),
      404,
      'decision.not_found',
    );
    await expectRefused(
      await supersede(here.workspace.slug, randomUUID()),
      404,
      'decision.not_found',
    );
    await expectUntouched(web.id);
    await expectUntouched(foreign.id);
  });

  it('refuses people outside the project and a deactivated member', async () => {
    const { workspace, web } = await fixture();
    const decision = await addDecision(web.id);

    const stranger = await createUser('Stranger');
    const outsider = await addPerson(workspace.id, null);
    for (const user of [stranger, outsider]) {
      await expectRefused(
        await supersede(workspace.slug, decision.id, { userId: user.id }),
        404,
        'project.not_found',
      );
    }
    const admin = await addPerson(workspace.id, null, 'ADMIN');
    await expectRefused(
      await supersede(workspace.slug, decision.id, { userId: admin.id }),
      403,
      'decision.write_forbidden',
    );

    const left = await addPerson(workspace.id, web.id);
    await stand.prisma.user.update({
      where: { id: left.id },
      data: { deactivatedAt: new Date() },
    });
    const refused = await supersede(workspace.slug, decision.id, { userId: left.id });
    expect(refused.status).toBe(401);

    await expectUntouched(decision.id);
  });

  it('refuses a member removed between the access check and the write', async () => {
    const { workspace, web } = await fixture();
    const decision = await addDecision(web.id);
    const member = await addPerson(workspace.id, web.id);

    let pending: Promise<Response> | undefined;
    await stand.prisma.$transaction(
      async (tx) => {
        const [holder] = await tx.$queryRaw<{ pid: number }[]>`
          SELECT pg_backend_pid() AS pid FROM project_members
          WHERE project_id = ${web.id}::uuid AND user_id = ${member.id}::uuid
          FOR UPDATE
        `;
        // The access check reads without a lock and passes; the write then waits for this row.
        pending = supersede(workspace.slug, decision.id, { userId: member.id });
        await waitFor(async () => {
          const [blocked] = await stand.prisma.$queryRaw<{ waiting: boolean }[]>`
            SELECT EXISTS (
              SELECT 1 FROM pg_stat_activity
              WHERE ${holder!.pid}::int = ANY(pg_blocking_pids(pid))
            ) AS waiting
          `;
          expect(blocked?.waiting).toBe(true);
        });
        await tx.projectMember.deleteMany({ where: { projectId: web.id, userId: member.id } });
      },
      { timeout: LOCK_HOLD_TIMEOUT_MS },
    );

    await expectRefused(await pending!, 403, 'decision.write_forbidden');
    await expectUntouched(decision.id);
  });

  it('validates the fields', async () => {
    const { workspace, web } = await fixture();
    const decision = await addDecision(web.id);
    const cases: [string, unknown][] = [
      ['reason', { ...INPUT, reason: '' }],
      ['reason', { ...INPUT, reason: ' \n ' }],
      ['reason', { ...INPUT, reason: 'r'.repeat(DECISION_SUPERSEDE_REASON_MAX_LENGTH + 1) }],
      ['reason', { ...INPUT, reason: 'a\u0000b' }],
      ['reason', { ...INPUT, reason: undefined }],
      ['title', { ...INPUT, title: undefined }],
      ['body', { ...INPUT, body: undefined }],
    ];
    for (const [path, body] of cases) {
      const response = await supersede(workspace.slug, decision.id, { body });
      expect(response.status).toBe(400);
      const { issues } = ValidationErrorResponse.parse(await response.json());
      expect(issues.map((issue) => issue.path)).toEqual([path]);
    }
    await expectUntouched(decision.id);
  });

  it('leaks nothing of a private discussion to a member outside it', async () => {
    const { workspace, web } = await fixture();
    const secret = await stand.prisma.channel.create({
      data: {
        type: 'PRIVATE',
        name: 'secret',
        workspaceId: workspace.id,
        projectId: web.id,
        createdById: DEFAULT_AUTHOR_ID,
        members: { create: { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' } },
      },
    });
    const message = await stand.prisma.message.create({
      data: {
        channelId: secret.id,
        authorId: DEFAULT_AUTHOR_ID,
        clientMsgId: randomUUID(),
        body: 'whispered words',
        bodyText: 'whispered words',
        seq: 1,
      },
    });
    const decision = await addDecision(web.id, message.id);
    const outsider = await addPerson(workspace.id, web.id);

    const response = await supersede(workspace.slug, decision.id, { userId: outsider.id });
    expect(response.status).toBe(201);
    const text = await response.text();
    expect(text).not.toContain('whispered');
    expect(DecisionResponseSchema.parse(JSON.parse(text)).sourceMessage).toBeNull();
    const old = await read(workspace.slug, decision.id, outsider.id);
    expect(old.sourceMessage?.channelReadable).toBe(false);
    // The answer to the replacement, the replaced decision and the whole chain in the list: no
    // text and no id of the discussion (UL-873).
    const log = await request(
      'GET',
      `/workspaces/${workspace.slug}/projects/WEB/decisions`,
      outsider.id,
    );
    expect(log.status).toBe(200);
    for (const answer of [text, JSON.stringify(old), await log.text()]) {
      expect(answer).toContain(decision.id);
      expect(answer).not.toContain('whispered');
      expect(answer).not.toContain(secret.id);
      expect(answer).not.toContain(message.id);
    }
  });

  it('deletes a project together with its chain', async () => {
    const { workspace, web } = await fixture();
    const decision = await addDecision(web.id);
    expect((await supersede(workspace.slug, decision.id)).status).toBe(201);

    // The self-reference is ON DELETE RESTRICT: it must not stop the cascade from the project.
    await stand.prisma.project.delete({ where: { id: web.id } });
    expect(await stand.prisma.decision.count({ where: { projectId: web.id } })).toBe(0);
  });
});
