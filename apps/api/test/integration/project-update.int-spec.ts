// Saving the name and the description of a project next to somebody else's save, on real Postgres
// (UL-1129): what the request expects is compared under the lock of the project row.
import {
  HttpErrorResponse,
  ProjectResponseSchema,
  ProjectVersionConflictResponseSchema,
} from '@app/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectRole, WsRole } from '../../src/generated/prisma/client.js';
import { RealtimePublisher } from '../../src/core/realtime/realtime-publisher.js';
import { WorkspaceRepository } from '../../src/modules/workspace/workspace.repository.js';
import { authorization } from './support/http.js';
import { waitingOn } from './support/locks.js';
import { useStand } from './support/stand.js';
import { LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'], realtime: false });

const OLD = { name: 'Old name', description: 'Old description' };
let projectId: string;
/** Two admins of the project on two api instances, a member of it, and one outside it. */
let people: Record<'anna' | 'boris' | 'reader' | 'outsider', string>;

beforeEach(async () => {
  const create = async (name: string) => {
    const { id } = await stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name,
        email: `${name}@users.invalid`,
        passwordHash: '!',
      },
    });
    return id;
  };
  people = {
    anna: await create('anna'),
    boris: await create('boris'),
    reader: await create('reader'),
    outsider: await create('outsider'),
  };
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: 'Team',
      slug: 'team',
      members: {
        create: Object.values(people).map((userId) => ({ userId, role: WsRole.MEMBER })),
      },
    },
  });
  const project = await stand.prisma.project.create({
    data: {
      ...OLD,
      workspaceId: workspace.id,
      key: 'WEB',
      members: {
        create: [
          { userId: people.anna, role: ProjectRole.ADMIN },
          { userId: people.boris, role: ProjectRole.ADMIN },
          { userId: people.reader, role: ProjectRole.MEMBER },
        ],
      },
    },
  });
  projectId = project.id;
});

/** Signs the person in first: a new session locks the user row that the request locks too. */
async function saverOf(userId: string, instance = 0) {
  const app = stand.apps[instance]!;
  const url = `${await app.getUrl()}/api/workspaces/team/projects/WEB`;
  const headers = {
    authorization: await authorization(app, userId),
    'content-type': 'application/json',
  };
  return (body: unknown) => fetch(url, { method: 'PATCH', headers, body: JSON.stringify(body) });
}

const stored = () =>
  stand.prisma.project.findUniqueOrThrow({
    where: { id: projectId },
    select: { name: true, description: true },
  });

/** Another one after every write of the row, also of the same values. */
async function rowVersion() {
  const [row] = await stand.prisma.$queryRaw<{ xmin: string }[]>`
    SELECT xmin::text AS xmin FROM projects WHERE id = ${projectId}::uuid`;
  return row!.xmin;
}

async function conflictOf(response: Response) {
  expect(response.status).toBe(409);
  return ProjectVersionConflictResponseSchema.parse(await response.json()).project;
}

/**
 * A colleague's save that is written and not committed yet. `save` is sent meanwhile, has to wait for
 * it, and answers once it is committed.
 */
async function saveDuring(
  theirs: { name?: string; description?: string },
  save: () => Promise<Response>,
): Promise<Response> {
  let saving: Promise<Response> | undefined;
  try {
    await stand.prisma.$transaction(
      async (tx) => {
        await tx.project.update({ where: { id: projectId }, data: theirs });
        const [holder] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        saving = save();
        await waitFor(async () => {
          if ((await waitingOn(stand.prisma, holder!.pid)) === null) {
            throw new Error('The save does not wait for the project row yet');
          }
        });
      },
      { timeout: LOCK_HOLD_TIMEOUT_MS },
    );
    return await saving!;
  } finally {
    await saving?.catch(() => {});
  }
}

describe('two saves of a project at the same moment (UL-1129)', () => {
  it('refuses the one that has not seen the other, and tells what is stored', async () => {
    const save = await saverOf(people.anna);
    const response = await saveDuring({ description: 'Theirs' }, () =>
      save({ description: 'Mine', expected: { description: [OLD.description] } }),
    );
    expect(await conflictOf(response)).toEqual({
      id: projectId,
      key: 'WEB',
      name: OLD.name,
      description: 'Theirs',
      canCreateChannel: true,
    });
    expect(await stored()).toEqual({ ...OLD, description: 'Theirs' });
  });

  it('keeps both when they change different fields', async () => {
    const save = await saverOf(people.anna);
    const response = await saveDuring({ description: 'Theirs' }, () =>
      save({ name: 'Mine', expected: { name: [OLD.name] } }),
    );
    expect(response.status).toBe(200);
    // The answer has the colleague's text too.
    expect(ProjectResponseSchema.parse(await response.json())).toMatchObject({
      name: 'Mine',
      description: 'Theirs',
    });
    expect(await stored()).toEqual({ name: 'Mine', description: 'Theirs' });
  });

  it('is no conflict when both write the same text', async () => {
    const save = await saverOf(people.anna);
    const response = await saveDuring({ name: 'Same' }, () =>
      save({ name: 'Same', expected: { name: [OLD.name] } }),
    );
    expect(response.status).toBe(200);
    expect(await stored()).toEqual({ ...OLD, name: 'Same' });
  });

  it('lets exactly one of two requests through two instances win', async () => {
    const saves = await Promise.all([saverOf(people.anna, 0), saverOf(people.boris, 1)]);
    for (let round = 0; round < 10; round += 1) {
      const { name } = await stored();
      const texts = [`Anna ${String(round)}`, `Boris ${String(round)}`];
      const answers = await Promise.all(
        saves.map((save, index) => save({ name: texts[index], expected: { name: [name] } })),
      );
      expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
      const winner = texts[answers.findIndex(({ status }) => status === 200)];
      expect(await stored()).toEqual({ ...OLD, name: winner });
      const refused = answers.find(({ status }) => status === 409)!;
      expect((await conflictOf(refused)).name).toBe(winner);
    }
  });
});

describe('what a save of a project expects', () => {
  it('leaves alone the field that is not sent', async () => {
    const save = await saverOf(people.anna);
    expect((await save({ name: 'New name' })).status).toBe(200);
    expect(await stored()).toEqual({ ...OLD, name: 'New name' });
    const cleared = { description: '', expected: { description: [OLD.description] } };
    expect((await save(cleared)).status).toBe(200);
    expect(await stored()).toEqual({ name: 'New name', description: '' });
  });

  it('saves nothing of a request when one of its two fields is a conflict', async () => {
    const save = await saverOf(people.anna);
    await stand.prisma.project.update({ where: { id: projectId }, data: { name: 'Theirs' } });
    const mine = { name: 'Mine', description: 'Mine too' };
    const refused = await save({
      ...mine,
      expected: { name: [OLD.name], description: [OLD.description] },
    });
    expect((await conflictOf(refused)).name).toBe('Theirs');
    expect(await stored()).toEqual({ ...OLD, name: 'Theirs' });
    // Agreed to what the answer has told.
    const agreed = await save({
      ...mine,
      expected: { name: [OLD.name, 'Theirs'], description: [OLD.description] },
    });
    expect(agreed.status).toBe(200);
    expect(await stored()).toEqual(mine);
  });

  it('takes a save sent again after a lost answer, and the next one over it', async () => {
    const save = await saverOf(people.anna);
    const first = { name: '  Mine  ', expected: { name: [OLD.name] } };
    expect((await save(first)).status).toBe(200);
    const version = await rowVersion();
    const again = await save(first);
    expect(again.status).toBe(200);
    expect(await rowVersion()).toBe(version);
    expect(ProjectResponseSchema.parse(await again.json()).name).toBe('Mine');
    const next = { name: 'Mine, further', expected: { name: [OLD.name, 'Mine'] } };
    expect((await save(next)).status).toBe(200);
    expect(await stored()).toEqual({ ...OLD, name: 'Mine, further' });
    // The first one arrives late: it does not bring its text back.
    expect((await save(first)).status).toBe(409);
    expect(await stored()).toEqual({ ...OLD, name: 'Mine, further' });
  });

  it('compares the texts exactly', async () => {
    const save = await saverOf(people.anna);
    for (const name of ['old name', 'Old name ', 'Old']) {
      expect((await save({ name: 'Mine', expected: { name: [name] } })).status).toBe(409);
    }
    expect(await stored()).toEqual(OLD);
    // A text from before the limits and the trimming can still be named, and replaced.
    const odd = ` ${'x'.repeat(200)} `;
    await stand.prisma.project.update({ where: { id: projectId }, data: { name: odd } });
    expect((await save({ name: 'Mine', expected: { name: [odd] } })).status).toBe(200);
  });

  it('replaces both fields for a client that expects nothing, as before', async () => {
    const save = await saverOf(people.anna);
    await stand.prisma.project.update({ where: { id: projectId }, data: { name: 'Theirs' } });
    const body = { name: 'Mine', description: '' };
    for (let time = 0; time < 2; time += 1) {
      const response = await save(body);
      expect(response.status).toBe(200);
      expect(ProjectResponseSchema.parse(await response.json())).toMatchObject(body);
      expect(await stored()).toEqual(body);
    }
  });

  it('answers 400 without a field, and for an expected value of a field that is not sent', async () => {
    const save = await saverOf(people.anna);
    for (const body of [{}, { name: 'Mine', expected: { description: ['x'] } }]) {
      expect((await save(body)).status).toBe(400);
    }
    expect(await stored()).toEqual(OLD);
  });

  it('tells nobody of a refused, an unchanged or a good save, as before', async () => {
    const save = await saverOf(people.anna);
    const publisher = stand.apps[0]!.get(RealtimePublisher);
    const methods = [
      'publish',
      'publishToUsers',
      'publishToChannel',
      'publishToPeople',
      'publishToTaskReaders',
    ] as const;
    const spies = methods.map((method) => vi.spyOn(publisher, method));
    const outbox = await stand.prisma.outbox.count();
    try {
      expect((await save({ name: 'Mine', expected: { name: ['x'] } })).status).toBe(409);
      expect((await save({ name: OLD.name, expected: { name: ['x'] } })).status).toBe(200);
      expect((await save({ name: 'Mine', expected: { name: [OLD.name] } })).status).toBe(200);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      expect(await stand.prisma.outbox.count()).toBe(outbox);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe('a save of a project by somebody without the right', () => {
  const stale = { name: 'Mine', expected: { name: ['Something else'] } };
  const agreeing = { name: OLD.name, expected: { name: [OLD.name] } };

  it.each([
    ['reader', 403, 'project.update_forbidden'],
    ['outsider', 404, 'project.not_found'],
  ] as const)('a %s gets %i for any expected value', async (who, status, code) => {
    const save = await saverOf(people[who]);
    for (const body of [stale, agreeing, { name: 'Mine' }]) {
      const response = await save(body);
      expect(response.status).toBe(status);
      const text = await response.text();
      // Neither the stored text nor whether the guess was right.
      expect(HttpErrorResponse.parse(JSON.parse(text)).code).toBe(code);
      expect(text).not.toContain(OLD.name);
      expect(text).not.toContain(OLD.description);
    }
    expect(await stored()).toEqual(OLD);
  });

  it.each([
    ['lowered', 403],
    ['removed', 404],
  ] as const)('a right %s after the first check gives %i, not a conflict', async (how, status) => {
    const save = await saverOf(people.anna);
    const repository = stand.apps[0]!.get(WorkspaceRepository);
    const write = repository.updateProject.bind(repository);
    const membership = { projectId_userId: { projectId, userId: people.anna } };
    const spy = vi.spyOn(repository, 'updateProject').mockImplementationOnce(async (...args) => {
      if (how === 'removed') await stand.prisma.projectMember.delete({ where: membership });
      else {
        await stand.prisma.projectMember.update({
          where: membership,
          data: { role: ProjectRole.MEMBER },
        });
      }
      return write(...args);
    });
    try {
      const response = await save(stale);
      expect(response.status).toBe(status);
      expect(await response.text()).not.toContain(OLD.name);
    } finally {
      spy.mockRestore();
    }
    expect(await stored()).toEqual(OLD);
  });
});
