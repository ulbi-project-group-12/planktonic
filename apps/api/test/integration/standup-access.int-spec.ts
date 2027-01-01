// UL-376: who gets what from the standup of a project. One table, route × caller, over every
// standup route of the OpenAPI document; docs/standup-access-test-cases.md is the same table for
// people. The expected answers come from the ticket and ADR-0002, not from the code.
// Run with `pnpm test:integration`.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  type ErrorCode,
  GetMessagesResponse,
  GetThreadResponse,
  ListStandupRunsResponseSchema,
  StandupAnswerSchema,
  StandupRunDetailSchema,
  StandupSettingsResponseSchema,
  StandupSummarySchema,
} from '@app/contracts';
import { createOpenApiDocument } from '../../src/core/openapi/swagger.setup.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { StandupRunRepository } from '../../src/modules/standups/standup-run.repository.js';
import { authorization } from './support/http.js';
import { impersonate } from './support/impersonate.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

const DAY = '2026-12-10';

/** The callers, in the order they run: the control first, it proves the urls and the fixture. */
const CALLERS = [
  'project admin',
  'no token',
  'owner of another workspace',
  'owner of another workspace, under their own slug',
  'workspace member outside the project',
  'removed from the project after answering',
  'deactivated project member',
  'project member',
  'workspace admin outside the project',
  'project member, standup channel private without them',
  'project admin, standup channel private without them',
  'workspace admin outside the project, standup channel private',
] as const;
type Caller = (typeof CALLERS)[number];

interface Expected {
  status: number;
  code?: ErrorCode;
  /** A 200 that says nothing about the standup channel: its id and what hangs on it are `null`. */
  channelHidden?: true;
}

const OK: Expected = { status: 200 };
/** A summary is being made for them (UL-407). */
const STARTED: Expected = { status: 202 };
const NO_CHANNEL: Expected = { status: 200, channelHidden: true };
const SIGNED_OUT: Expected = { status: 401 };
const HIDDEN: Expected = { status: 404, code: 'project.not_found' };
/** Who cannot read the standup channel is not told that the day has a thread. */
const NO_DAY: Expected = { status: 404, code: 'standup.run_not_found' };
const NOT_MANAGER: Expected = { status: 403, code: 'standup.manage_forbidden' };
const NOT_MEMBER: Expected = { status: 403, code: 'standup.answer_forbidden' };
const UNAVAILABLE: Expected = { status: 409, code: 'standup.answer_unavailable' };

/** The answers of a caller who is refused on every route alike. */
const refusedEverywhere = {
  'no token': SIGNED_OUT,
  'owner of another workspace': HIDDEN,
  'owner of another workspace, under their own slug': HIDDEN,
  'workspace member outside the project': HIDDEN,
  'removed from the project after answering': HIDDEN,
  // The token of a deactivated account is refused before any project check: 401, not 404.
  'deactivated project member': SIGNED_OUT,
} satisfies Partial<Record<Caller, Expected>>;

const TABLE = {
  'GET /api/workspaces/{slug}/projects/{key}/standup': {
    ...refusedEverywhere,
    'project admin': OK,
    'project member': OK,
    'workspace admin outside the project': OK,
    'project member, standup channel private without them': NO_CHANNEL,
    'project admin, standup channel private without them': NO_CHANNEL,
    'workspace admin outside the project, standup channel private': NO_CHANNEL,
  },
  'PUT /api/workspaces/{slug}/projects/{key}/standup': {
    ...refusedEverywhere,
    'project admin': OK,
    'project member': NOT_MANAGER,
    'workspace admin outside the project': OK,
    'project member, standup channel private without them': NOT_MANAGER,
    // They manage the standup without knowing its channel: saving takes choosing a public one.
    'project admin, standup channel private without them': OK,
    'workspace admin outside the project, standup channel private': OK,
  },
  'GET /api/workspaces/{slug}/projects/{key}/standup/runs': {
    ...refusedEverywhere,
    'project admin': OK,
    'project member': OK,
    'workspace admin outside the project': NO_CHANNEL,
    'project member, standup channel private without them': NO_CHANNEL,
    'project admin, standup channel private without them': NO_CHANNEL,
    'workspace admin outside the project, standup channel private': NO_CHANNEL,
  },
  'GET /api/workspaces/{slug}/projects/{key}/standup/runs/{localDate}': {
    ...refusedEverywhere,
    'project admin': OK,
    'project member': OK,
    'workspace admin outside the project': NO_CHANNEL,
    'project member, standup channel private without them': NO_CHANNEL,
    'project admin, standup channel private without them': NO_CHANNEL,
    'workspace admin outside the project, standup channel private': NO_CHANNEL,
  },
  'PUT /api/workspaces/{slug}/projects/{key}/standup/runs/{localDate}/answer': {
    ...refusedEverywhere,
    'project admin': OK,
    'project member': OK,
    'workspace admin outside the project': NOT_MEMBER,
    'project member, standup channel private without them': UNAVAILABLE,
    'project admin, standup channel private without them': UNAVAILABLE,
    'workspace admin outside the project, standup channel private': NOT_MEMBER,
  },
  'GET /api/workspaces/{slug}/projects/{key}/standup/runs/{localDate}/summary': {
    ...refusedEverywhere,
    'project admin': OK,
    'project member': OK,
    'workspace admin outside the project': NO_CHANNEL,
    'project member, standup channel private without them': NO_CHANNEL,
    'project admin, standup channel private without them': NO_CHANNEL,
    'workspace admin outside the project, standup channel private': NO_CHANNEL,
  },
  'POST /api/workspaces/{slug}/projects/{key}/standup/runs/{localDate}/summary': {
    ...refusedEverywhere,
    'project admin': STARTED,
    'project member': STARTED,
    'workspace admin outside the project': NO_DAY,
    'project member, standup channel private without them': NO_DAY,
    'project admin, standup channel private without them': NO_DAY,
    'workspace admin outside the project, standup channel private': NO_DAY,
  },
} satisfies Record<string, Record<Caller, Expected>>;

type Endpoint = keyof typeof TABLE;
const ENDPOINTS = Object.keys(TABLE) as Endpoint[];
const CELLS = CALLERS.flatMap((caller) =>
  ENDPOINTS.map((endpoint) => ({ caller, endpoint, expected: TABLE[endpoint][caller] })),
);

/**
 * Project WEB with a standup of two questions in its public channel, the day of 10 December open
 * and one answer in it, by `leaver`, with a summary that repeats it; next to it another workspace with its owner.
 */
async function fixture() {
  const unique = randomUUID().replaceAll('-', '').slice(0, 12);
  const user = (label: string) =>
    stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name: `${label}-${unique}`,
        email: `${label}-${unique}@users.invalid`,
        passwordHash: '!',
      },
    });
  const admin = await user('admin');
  const member = await user('member');
  const leaver = await user('leaver');
  const deactivated = await user('deactivated');
  const workspaceAdmin = await user('wsadmin');
  const outsider = await user('outsider');
  const stranger = await user('stranger');

  const slug = `it-${unique}`;
  const otherSlug = `other-${unique}`;
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: {
        create: [
          { userId: admin.id, role: 'MEMBER' },
          { userId: member.id, role: 'MEMBER' },
          { userId: leaver.id, role: 'MEMBER' },
          { userId: deactivated.id, role: 'MEMBER' },
          { userId: workspaceAdmin.id, role: 'ADMIN' },
          { userId: outsider.id, role: 'MEMBER' },
        ],
      },
    },
  });
  await stand.prisma.workspace.create({
    data: {
      name: otherSlug,
      slug: otherSlug,
      members: { create: { userId: stranger.id, role: 'OWNER' } },
    },
  });
  const project = await stand.prisma.project.create({
    data: {
      workspaceId: workspace.id,
      key: 'WEB',
      name: `secret-project-${unique}`,
      members: {
        create: [
          { userId: admin.id, role: 'ADMIN' },
          { userId: member.id, role: 'MEMBER' },
          { userId: leaver.id, role: 'MEMBER' },
          { userId: deactivated.id, role: 'MEMBER' },
        ],
      },
    },
  });
  const channel = await stand.prisma.channel.create({
    data: {
      workspaceId: workspace.id,
      projectId: project.id,
      type: 'PUBLIC',
      name: `daily-${unique}`,
      createdById: admin.id,
    },
  });

  // Another public channel: what a manager can choose instead of a standup channel they do not know.
  const general = await stand.prisma.channel.create({
    data: {
      workspaceId: workspace.id,
      projectId: project.id,
      type: 'PUBLIC',
      name: `general-${unique}`,
      createdById: admin.id,
    },
  });

  const questions = [`secret-question-done-${unique}`, `secret-question-blocked-${unique}`];
  const settings = {
    channelId: channel.id,
    questions: questions.map((text) => ({ text })),
    localTime: '09:00',
    days: [1, 2, 3, 4, 5, 6, 7],
    tz: 'UTC',
    enabled: true,
  };
  const base = `/api/workspaces/${slug}/projects/WEB/standup`;
  const saved = await send(await signIn(admin.id), 'PUT', base, settings);
  expect(saved.status).toBe(200);
  const config = await stand.prisma.standupConfig.findUniqueOrThrow({
    where: { projectId: project.id },
  });
  const runs = new StandupRunRepository(stand.prisma as unknown as PrismaService);
  expect((await runs.openRun(config.id, new Date(`${DAY}T09:00:00.000Z`))).status).toBe('created');
  const run = await stand.prisma.standupRun.findFirstOrThrow({ where: { configId: config.id } });
  const questionId = (run.questions as { id: string }[])[0]!.id;

  const answer = `secret-answer-${unique}`;
  const answered = await send(await signIn(leaver.id), 'PUT', `${base}/runs/${DAY}/answer`, {
    answers: [{ questionId, text: answer }],
    base: null,
  });
  expect(answered.status).toBe(200);
  const { messageId, version } = StandupAnswerSchema.parse(await answered.json());
  await stand.prisma.standupSummary.create({
    data: {
      runId: run.id,
      status: 'READY',
      runToken: randomUUID(),
      requestedById: leaver.id,
      requestedAt: new Date(),
      generatedAt: new Date(),
      sections: { progress: [{ text: answer, sources: [1] }], blockers: [], helpNeeded: [] },
      sources: [{ messageId, messageVersion: version, n: 1 }],
      sourceMessageIds: [messageId],
    },
  });

  const people = [admin, member, leaver, deactivated, workspaceAdmin, outsider];
  return {
    slug,
    otherSlug,
    admin,
    member,
    leaver,
    deactivated,
    workspaceAdmin,
    outsider,
    stranger,
    projectId: project.id,
    channelId: channel.id,
    generalId: general.id,
    rootId: run.threadRootId!,
    questionId,
    settings,
    answered: { messageId, version },
    /** What an answer to somebody who may not know the channel must not carry anywhere. */
    channelTraces: [answer, channel.name!, channel.id, run.threadRootId!],
    /** What a refusal must not say: nothing that names the project, its standup or its people. */
    secrets: [project.name, channel.name!, ...questions, answer, ...people.map((p) => p.name)],
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function signIn(userId: string) {
  return authorization(stand.apps[0]!, userId);
}

async function send(bearer: string | null, method: string, path: string, body?: unknown) {
  return fetch(`${await stand.apps[0]!.getUrl()}${path}`, {
    method,
    headers: {
      ...(bearer === null ? {} : { authorization: bearer }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** Makes the fixture match the caller and signs them in. */
async function arrange(f: Fixture, caller: Caller) {
  const as = async (userId: string, slug = f.slug) => ({ bearer: await signIn(userId), slug });
  switch (caller) {
    case 'project admin':
      return as(f.admin.id);
    case 'no token':
      return { bearer: null, slug: f.slug };
    case 'owner of another workspace':
      return as(f.stranger.id);
    case 'owner of another workspace, under their own slug':
      return as(f.stranger.id, f.otherSlug);
    case 'workspace member outside the project':
      return as(f.outsider.id);
    case 'removed from the project after answering': {
      await stand.prisma.projectMember.delete({
        where: { projectId_userId: { projectId: f.projectId, userId: f.leaver.id } },
      });
      return as(f.leaver.id);
    }
    case 'deactivated project member': {
      // Signed in first: the account is deactivated while a session of it is open.
      const signedIn = await as(f.deactivated.id);
      await stand.prisma.user.update({
        where: { id: f.deactivated.id },
        data: { deactivatedAt: new Date() },
      });
      return signedIn;
    }
    case 'project member':
      return as(f.member.id);
    case 'workspace admin outside the project':
      return as(f.workspaceAdmin.id);
    case 'project member, standup channel private without them': {
      await stand.prisma.channel.update({ where: { id: f.channelId }, data: { type: 'PRIVATE' } });
      // `leaver`, still in the project here: they wrote the answer, so `myAnswer: null` says something.
      return as(f.leaver.id);
    }
    case 'project admin, standup channel private without them': {
      await stand.prisma.channel.update({ where: { id: f.channelId }, data: { type: 'PRIVATE' } });
      return as(f.admin.id);
    }
    case 'workspace admin outside the project, standup channel private': {
      await stand.prisma.channel.update({ where: { id: f.channelId }, data: { type: 'PRIVATE' } });
      return as(f.workspaceAdmin.id);
    }
  }
}

/** The managers who do not know the standup channel: they save with another one. */
const MANAGERS_WITHOUT_CHANNEL: readonly Caller[] = [
  'project admin, standup channel private without them',
  'workspace admin outside the project, standup channel private',
];

/** A valid request body for the writes, one that would change something if it got through. */
function requestBody(f: Fixture, endpoint: Endpoint, caller: Caller): unknown {
  switch (endpoint) {
    case 'PUT /api/workspaces/{slug}/projects/{key}/standup':
      return {
        ...f.settings,
        ...(MANAGERS_WITHOUT_CHANNEL.includes(caller) ? { channelId: f.generalId } : {}),
        localTime: '10:30',
        enabled: false,
      };
    case 'PUT /api/workspaces/{slug}/projects/{key}/standup/runs/{localDate}/answer':
      return {
        answers: [{ questionId: f.questionId, text: 'overwritten' }],
        // The one who has answered sends what their open form holds.
        base:
          caller === 'removed from the project after answering' ||
          caller === 'project member, standup channel private without them'
            ? f.answered
            : null,
      };
    default:
      return undefined;
  }
}

/** Everything a standup write could touch. */
async function stored() {
  return {
    configs: await stand.prisma.standupConfig.findMany(),
    answers: await stand.prisma.standupAnswer.findMany({ orderBy: { id: 'asc' } }),
    messages: await stand.prisma.message.findMany({ orderBy: { id: 'asc' } }),
    summaries: await stand.prisma.standupSummary.findMany(),
  };
}

/** The fields about the standup channel in a successful read: hidden or filled. */
function expectChannelFields(endpoint: Endpoint, body: unknown, hidden: boolean) {
  const none = { channelId: null, threadRootId: null, answerCount: null };
  if (endpoint === 'GET /api/workspaces/{slug}/projects/{key}/standup') {
    const { config, channels } = StandupSettingsResponseSchema.parse(body);
    // Only the channel is hidden: the rest of the settings is for everybody who reads the project.
    expect(config?.questions).toHaveLength(2);
    if (hidden) expect(config?.channelId).toBeNull();
    else expect(channels.map(({ id }) => id)).toContain(config?.channelId);
  }
  if (endpoint === 'GET /api/workspaces/{slug}/projects/{key}/standup/runs') {
    const { runs } = ListStandupRunsResponseSchema.parse(body);
    expect(runs).toHaveLength(1);
    if (hidden) expect(runs[0]).toMatchObject(none);
    else expect(Object.values(pickChannel(runs[0]!))).not.toContain(null);
  }
  if (endpoint === 'GET /api/workspaces/{slug}/projects/{key}/standup/runs/{localDate}') {
    const run = StandupRunDetailSchema.parse(body);
    if (hidden) {
      expect(run).toMatchObject({ ...none, participation: null, myAnswer: null, canAnswer: false });
    } else {
      expect(Object.values(pickChannel(run))).not.toContain(null);
      expect(run.participation?.answered).toHaveLength(1);
    }
  }
}

/** The summary of the day: the whole of it, or the body of a day that has none. */
function expectSummary(body: unknown, { status }: Expected, hidden: boolean) {
  const summary = StandupSummarySchema.parse(body);
  if (hidden) {
    expect(summary).toEqual({
      ...{ status: 'NONE', sections: null, citations: [], coverage: null, stale: false },
      ...{ generatedAt: null, error: null, canGenerate: false },
    });
    return;
  }
  expect(summary.status).toBe(status === 202 ? 'PENDING' : 'READY');
  expect(summary.sections?.progress).toHaveLength(1);
  expect(summary.citations).toMatchObject([{ n: 1, state: 'AVAILABLE' }]);
}

function pickChannel(run: {
  channelId: string | null;
  threadRootId: string | null;
  answerCount: number | null;
}) {
  const { channelId, threadRootId, answerCount } = run;
  return { channelId, threadRootId, answerCount };
}

describe('access to the standup of a project (UL-376)', () => {
  it('has a row for every standup route of the OpenAPI document', () => {
    const { paths } = createOpenApiDocument(stand.apps[0]!);
    const routes = Object.entries(paths).flatMap(([path, item]) =>
      Object.entries(item as Record<string, { operationId?: string }>)
        .filter(([, op]) => /standup/i.test(path) || /standup/i.test(op.operationId ?? ''))
        .map(([method]) => `${method.toUpperCase()} ${path}`),
    );

    expect(routes.length).toBeGreaterThanOrEqual(5);
    expect(routes.sort()).toEqual([...ENDPOINTS].sort());
  });

  it.each(CELLS)(
    '$caller: $endpoint → $expected.status',
    async ({ caller, endpoint, expected }) => {
      const f = await fixture();
      const { bearer, slug } = await arrange(f, caller);
      const [method, template] = endpoint.split(' ') as [string, string];
      const path = template
        .replace('{slug}', slug)
        .replace('{key}', 'WEB')
        .replace('{localDate}', DAY);
      const before = await stored();

      const response = await send(bearer, method, path, requestBody(f, endpoint, caller));

      const text = await response.text();
      expect(response.status, text).toBe(expected.status);
      if (expected.status < 300) {
        if (endpoint.endsWith('/summary')) {
          expectSummary(JSON.parse(text), expected, expected.channelHidden === true);
        }
        expectChannelFields(endpoint, JSON.parse(text), expected.channelHidden === true);
        if (expected.channelHidden) {
          for (const trace of f.channelTraces) expect(text).not.toContain(trace);
        }
        if (endpoint === 'PUT /api/workspaces/{slug}/projects/{key}/standup') {
          expect(JSON.parse(text)).toMatchObject({
            config: { localTime: '10:30', enabled: false },
          });
          if (MANAGERS_WITHOUT_CHANNEL.includes(caller)) {
            expect(JSON.parse(text)).toMatchObject({ config: { channelId: f.generalId } });
            for (const trace of f.channelTraces) expect(text).not.toContain(trace);
          }
        }
        if (endpoint.endsWith('/answer')) {
          expect(StandupAnswerSchema.parse(JSON.parse(text)).answers).toMatchObject([
            { text: 'overwritten' },
          ]);
        }
        return;
      }
      if (expected.code) expect(JSON.parse(text)).toMatchObject({ code: expected.code });
      for (const secret of f.secrets) expect(text).not.toContain(secret);
      expect(await stored()).toEqual(before);
    },
  );

  // The thread of the day is read through the channel, not through a standup route, so the
  // OpenAPI check does not see these two.
  it.each([
    { caller: 'project admin', status: 200 },
    { caller: 'project member', status: 200 },
    { caller: 'no token', status: 401 },
    { caller: 'owner of another workspace', status: 404 },
    { caller: 'workspace member outside the project', status: 404 },
    { caller: 'removed from the project after answering', status: 404 },
    { caller: 'deactivated project member', status: 401 },
    { caller: 'workspace admin outside the project', status: 404 },
    { caller: 'project member, standup channel private without them', status: 404 },
  ] as const)('$caller: the thread of the day → $status', async ({ caller, status }) => {
    const f = await fixture();
    const { bearer } = await arrange(f, caller);
    const channel = `/api/channels/${f.channelId}/messages`;

    for (const path of [channel, `${channel}/${f.rootId}/replies`]) {
      const response = await send(bearer, 'GET', path);

      const text = await response.text();
      expect(response.status, `${path} ${text}`).toBe(status);
      if (status === 404) expect(JSON.parse(text)).toMatchObject({ code: 'channel.not_found' });
      if (status !== 200) {
        for (const secret of f.secrets) expect(text).not.toContain(secret);
      } else if (path === channel) {
        const { messages } = GetMessagesResponse.parse(JSON.parse(text));
        expect(messages.map(({ id }) => id)).toContain(f.rootId);
      } else {
        const { replies } = GetThreadResponse.parse(JSON.parse(text));
        expect(replies.map(({ id }) => id)).toEqual([f.answered.messageId]);
      }
    }
  });

  // A manager who tries ids learns nothing from the refusal (UL-856).
  it('refuses the private channel and one that does not exist alike', async () => {
    const f = await fixture();
    const { bearer, slug } = await arrange(
      f,
      'workspace admin outside the project, standup channel private',
    );
    const path = `/api/workspaces/${slug}/projects/WEB/standup`;
    const refusal = async (channelId: string) => {
      const response = await send(bearer, 'PUT', path, { ...f.settings, channelId });
      return { status: response.status, body: await response.text() };
    };

    const hidden = await refusal(f.channelId);

    expect(hidden.status).toBe(400);
    expect(await refusal(randomUUID())).toEqual(hidden);
  });

  // A support session (ADR-0007) as a member who is in the private channel: the member reads it,
  // the session must not. The member is `leaver`, who wrote the answer.
  it('keeps the private standup channel from a support session, and lets it write nothing', async () => {
    const f = await fixture();
    await stand.prisma.channel.update({ where: { id: f.channelId }, data: { type: 'PRIVATE' } });
    await stand.prisma.channelMember.create({
      data: { channelId: f.channelId, userId: f.leaver.id, role: 'MEMBER' },
    });
    const support = await impersonate(stand, f.leaver.id);
    const own = await signIn(f.leaver.id);
    const base = `/api/workspaces/${f.slug}/projects/WEB/standup`;

    for (const [endpoint, path] of [
      ['GET /api/workspaces/{slug}/projects/{key}/standup', base],
      ['GET /api/workspaces/{slug}/projects/{key}/standup/runs', `${base}/runs`],
      ['GET /api/workspaces/{slug}/projects/{key}/standup/runs/{localDate}', `${base}/runs/${DAY}`],
    ] as const) {
      // The control: the member's own session gets the channel, so it is hidden for support only.
      const mine = await send(own, 'GET', path);
      expect(mine.status).toBe(200);
      const seen: unknown = await mine.json();
      expectChannelFields(endpoint, seen, false);
      if (endpoint.endsWith('/{localDate}')) {
        expect(seen).toMatchObject({ myAnswer: { messageId: f.answered.messageId } });
      }

      const response = await send(support, 'GET', path);
      const text = await response.text();
      expect(response.status, text).toBe(200);
      expectChannelFields(endpoint, JSON.parse(text), true);
      for (const trace of f.channelTraces) expect(text).not.toContain(trace);
    }

    const before = await stored();
    for (const endpoint of [
      'PUT /api/workspaces/{slug}/projects/{key}/standup',
      'PUT /api/workspaces/{slug}/projects/{key}/standup/runs/{localDate}/answer',
    ] as const) {
      const path = endpoint.endsWith('/answer') ? `${base}/runs/${DAY}/answer` : base;
      const response = await send(support, 'PUT', path, requestBody(f, endpoint, 'project member'));
      const text = await response.text();
      expect(response.status, text).toBe(403);
      expect(JSON.parse(text)).toMatchObject({ code: 'impersonation.read_only' });
      for (const secret of f.secrets) expect(text).not.toContain(secret);
    }
    // The summary is closed to it altogether, as every AI route.
    for (const [method, code] of [
      ['GET', 'impersonation.forbidden'],
      ['POST', 'impersonation.read_only'],
    ] as const) {
      const response = await send(support, method, `${base}/runs/${DAY}/summary`);
      const text = await response.text();
      expect(response.status, text).toBe(403);
      expect(JSON.parse(text)).toMatchObject({ code });
      for (const secret of f.secrets) expect(text).not.toContain(secret);
    }
    expect(await stored()).toEqual(before);
  });
});
