import { createHash, randomUUID } from 'node:crypto';
import {
  CreateInviteResponseSchema,
  CreateWorkspaceRequestSchema,
  ListProjectsResponseSchema,
  ListWorkspacesResponseSchema,
  LoginResponseSchema,
  ProjectKeyConflictResponseSchema,
  ProjectDetailsResponseSchema,
  ProjectResponseSchema,
  ValidationErrorResponse,
  WorkspaceResponseSchema,
  WorkspaceSlugConflictResponseSchema,
} from '@app/contracts';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { SettingsService } from '../../src/core/settings/settings.service.js';
import { ProjectRole, WsRole } from '../../src/generated/prisma/client.js';
import { PasswordBreachService } from '../../src/modules/auth/register/password-breach.service.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { WorkspaceRepository } from '../../src/modules/workspace/workspace.repository.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const request = { name: 'My team', slug: 'my-team' };

// Registration asks an outside service whether the password is known to be leaked.
const passwordBreach = vi
  .spyOn(PasswordBreachService.prototype, 'isBlocked')
  .mockResolvedValue(false);
afterAll(() => {
  passwordBreach.mockRestore();
});

describe('POST /api/workspaces/:slug/projects', () => {
  async function postProject(userId: string) {
    const app = stand.apps[0]!;
    return fetch(`${await app.getUrl()}/api/workspaces/${request.slug}/projects`, {
      method: 'POST',
      headers: {
        authorization: await authorization(app, userId),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'Website', key: 'WEB' }),
    });
  }

  it('creates one project with its creator as admin and reports a concurrent key conflict', async () => {
    const workspace = WorkspaceResponseSchema.parse(await (await createWorkspace(request)).json());
    const responses = await Promise.all([
      postProject(DEFAULT_AUTHOR_ID),
      postProject(DEFAULT_AUTHOR_ID),
    ]);
    expect(responses.map(({ status }) => status).sort()).toEqual([201, 409]);
    const project = ProjectResponseSchema.parse(
      await responses.find(({ status }) => status === 201)!.json(),
    );
    expect(project).toMatchObject({ name: 'Website', key: 'WEB', description: '' });
    const conflict = ProjectKeyConflictResponseSchema.parse(
      await responses.find(({ status }) => status === 409)!.json(),
    );
    expect(conflict.issues[0]?.path).toBe('key');
    expect(await stand.prisma.project.count({ where: { workspaceId: workspace.id } })).toBe(1);
    expect(
      await stand.prisma.boardColumn.findMany({
        where: { projectId: project.id },
        select: { name: true, category: true },
        orderBy: { category: 'asc' },
      }),
    ).toEqual([
      { name: 'To do', category: 'TODO' },
      { name: 'In progress', category: 'IN_PROGRESS' },
      { name: 'Review', category: 'REVIEW' },
      { name: 'Done', category: 'DONE' },
    ]);
    expect(await stand.prisma.projectMember.findMany()).toEqual([
      { projectId: project.id, userId: DEFAULT_AUTHOR_ID, role: ProjectRole.ADMIN },
    ]);
  });

  it('returns 403 to a regular workspace member', async () => {
    const workspace = WorkspaceResponseSchema.parse(await (await createWorkspace(request)).json());
    const user = await stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name: 'Member',
        email: 'member@users.invalid',
        passwordHash: '!',
      },
    });
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: user.id, role: WsRole.MEMBER },
    });
    expect((await postProject(user.id)).status).toBe(403);
    expect(await stand.prisma.project.count()).toBe(0);
  });
});

it('lists and opens only projects visible to the current workspace member', async () => {
  const workspace = WorkspaceResponseSchema.parse(await (await createWorkspace(request)).json());
  const member = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: 'Member',
      email: 'project-reader@users.invalid',
      passwordHash: '!',
    },
  });
  await stand.prisma.workspaceMember.create({
    data: { workspaceId: workspace.id, userId: member.id, role: WsRole.MEMBER },
  });
  const visible = await stand.prisma.project.create({
    data: {
      workspaceId: workspace.id,
      key: 'WEB',
      name: 'Website',
      description: 'Company website',
      members: { create: { userId: member.id, role: ProjectRole.MEMBER } },
    },
  });
  await stand.prisma.project.create({
    data: { workspaceId: workspace.id, key: 'MOBILE', name: 'Mobile app' },
  });

  const app = stand.apps[0]!;
  const url = `${await app.getUrl()}/api/workspaces/${workspace.slug}/projects`;
  const get = async (userId: string, path = '') =>
    fetch(`${url}${path}`, { headers: { authorization: await authorization(app, userId) } });
  const ownerList = await get(DEFAULT_AUTHOR_ID);
  expect(ownerList.status).toBe(200);
  expect(ListProjectsResponseSchema.parse(await ownerList.json()).map(({ key }) => key)).toEqual([
    'MOBILE',
    'WEB',
  ]);
  const memberList = await get(member.id);
  expect(memberList.status).toBe(200);
  expect(ListProjectsResponseSchema.parse(await memberList.json()).map(({ key }) => key)).toEqual([
    'WEB',
  ]);
  const details = await get(member.id, '/WEB');
  expect(details.status).toBe(200);
  expect(ProjectDetailsResponseSchema.parse(await details.json())).toEqual({
    id: visible.id,
    key: 'WEB',
    name: 'Website',
    description: 'Company website',
    canEditProject: false,
    memberRole: 'MEMBER',
    canManageMembers: false,
    canReadTasks: true,
    canLeaveProject: true,
    canCreateChannel: true,
  });
  const ownerDetails = await get(DEFAULT_AUTHOR_ID, '/WEB');
  expect(ownerDetails.status).toBe(200);
  expect(ProjectDetailsResponseSchema.parse(await ownerDetails.json())).toMatchObject({
    canEditProject: true,
    memberRole: null,
    canManageMembers: true,
    canReadTasks: false,
    canLeaveProject: false,
  });

  // A deactivated account keeps its workspace and project rows but is listed nowhere.
  const deactivated = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      deactivatedAt: new Date(),
      name: 'Deactivated',
      email: 'project-deactivated@users.invalid',
      passwordHash: '!',
      workspaceMemberships: { create: { workspaceId: workspace.id, role: WsRole.MEMBER } },
      projectMemberships: { create: { projectId: visible.id, role: ProjectRole.MEMBER } },
    },
  });
  const deactivatedOutsideProject = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      deactivatedAt: new Date(),
      name: 'Deactivated candidate',
      email: 'project-deactivated-candidate@users.invalid',
      passwordHash: '!',
      workspaceMemberships: { create: { workspaceId: workspace.id, role: WsRole.MEMBER } },
    },
  });

  const members = await get(member.id, '/WEB/members');
  expect(members.status).toBe(200);
  expect(await members.json()).toEqual([
    { userId: member.id, name: member.name, role: 'MEMBER', avatarUrl: null },
  ]);
  expect((await get(member.id, '/WEB/member-candidates')).status).toBe(403);
  expect((await get(member.id, '/MOBILE/members')).status).toBe(404);

  const candidates = await get(DEFAULT_AUTHOR_ID, '/WEB/member-candidates');
  expect(candidates.status).toBe(200);
  expect(await candidates.json()).toEqual([
    { userId: DEFAULT_AUTHOR_ID, name: 'test-user', avatarUrl: null },
  ]);

  // A workspace MEMBER who is the project's ADMIN may add members, so sees the candidates.
  const lead = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: 'Lead',
      email: 'project-lead@users.invalid',
      passwordHash: '!',
      workspaceMemberships: { create: { workspaceId: workspace.id, role: WsRole.MEMBER } },
      projectMemberships: { create: { projectId: visible.id, role: ProjectRole.ADMIN } },
    },
  });
  const leadCandidates = await get(lead.id, '/WEB/member-candidates');
  expect(leadCandidates.status).toBe(200);
  const leadCandidateIds = ((await leadCandidates.json()) as { userId: string }[]).map(
    ({ userId }) => userId,
  );
  expect(leadCandidateIds).toEqual([DEFAULT_AUTHOR_ID]);
  expect(leadCandidateIds).not.toContain(deactivated.id);
  expect(leadCandidateIds).not.toContain(deactivatedOutsideProject.id);

  const outsider = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: 'Outsider',
      email: 'project-outsider@users.invalid',
      passwordHash: '!',
    },
  });
  expect((await get(outsider.id, '/WEB/members')).status).toBe(404);
  expect((await get(outsider.id, '/WEB/member-candidates')).status).toBe(404);
  expect((await get(member.id, '/MOBILE')).status).toBe(404);
  expect((await get(member.id, '/MISSING')).status).toBe(404);
});

it('lets a project admin edit its name and description and rejects a project member', async () => {
  const workspace = WorkspaceResponseSchema.parse(await (await createWorkspace(request)).json());
  const member = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: 'Editor',
      email: 'project-editor@users.invalid',
      passwordHash: '!',
    },
  });
  await stand.prisma.workspaceMember.create({
    data: { workspaceId: workspace.id, userId: member.id, role: WsRole.MEMBER },
  });
  const project = await stand.prisma.project.create({
    data: {
      workspaceId: workspace.id,
      key: 'WEB',
      name: 'Website',
      description: 'Original description',
      members: { create: { userId: member.id, role: ProjectRole.MEMBER } },
    },
  });
  const app = stand.apps[0]!;
  const url = `${await app.getUrl()}/api/workspaces/${workspace.slug}/projects/${project.key}`;
  const authorizationHeader = await authorization(app, member.id);
  const update = () =>
    fetch(url, {
      method: 'PATCH',
      headers: { authorization: authorizationHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ name: '  New website  ', description: '' }),
    });
  expect((await update()).status).toBe(403);
  expect(await stand.prisma.project.findUniqueOrThrow({ where: { id: project.id } })).toMatchObject(
    {
      name: project.name,
      description: project.description,
    },
  );

  await stand.prisma.projectMember.update({
    where: { projectId_userId: { projectId: project.id, userId: member.id } },
    data: { role: ProjectRole.ADMIN },
  });
  const response = await update();
  expect(response.status).toBe(200);
  expect(ProjectResponseSchema.parse(await response.json())).toEqual({
    id: project.id,
    key: 'WEB',
    name: 'New website',
    description: '',
    canCreateChannel: true,
  });

  const repository = app.get(WorkspaceRepository);
  const writeProject = repository.updateProject.bind(repository);
  const pendingUpdate = vi
    .spyOn(repository, 'updateProject')
    .mockImplementationOnce(async (...args) => {
      await stand.prisma.projectMember.update({
        where: { projectId_userId: { projectId: project.id, userId: member.id } },
        data: { role: ProjectRole.MEMBER },
      });
      return writeProject(...args);
    });
  try {
    const rejected = await fetch(url, {
      method: 'PATCH',
      headers: { authorization: authorizationHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Must not be saved', description: 'Must not be saved' }),
    });
    expect(pendingUpdate).toHaveBeenCalledOnce();
    expect(rejected.status).toBe(403);
    expect(
      await stand.prisma.project.findUniqueOrThrow({ where: { id: project.id } }),
    ).toMatchObject({
      name: 'New website',
      description: '',
    });
  } finally {
    pendingUpdate.mockRestore();
  }
});

it('lets a workspace admin outside the project edit it, hides it from other members', async () => {
  const workspace = WorkspaceResponseSchema.parse(await (await createWorkspace(request)).json());
  const [admin, outsider] = await Promise.all(
    ['ws-admin', 'outsider'].map((name) =>
      stand.prisma.user.create({
        data: {
          emailVerifiedAt: new Date(),
          name,
          email: `${name}@users.invalid`,
          passwordHash: '!',
        },
      }),
    ),
  );
  await stand.prisma.workspaceMember.createMany({
    data: [
      { workspaceId: workspace.id, userId: admin!.id, role: WsRole.ADMIN },
      { workspaceId: workspace.id, userId: outsider!.id, role: WsRole.MEMBER },
    ],
  });
  const project = await stand.prisma.project.create({
    data: { workspaceId: workspace.id, key: 'WEB', name: 'Website', description: 'Old' },
  });
  const app = stand.apps[0]!;
  const url = `${await app.getUrl()}/api/workspaces/${workspace.slug}/projects/${project.key}`;
  const patch = async (userId: string, body: unknown) =>
    fetch(url, {
      method: 'PATCH',
      headers: {
        authorization: await authorization(app, userId),
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });

  // A workspace member outside the project does not learn that it exists.
  expect((await patch(outsider!.id, { name: 'Hidden', description: '' })).status).toBe(404);
  const tooLong = await patch(admin!.id, { name: 'x'.repeat(81), description: '' });
  expect(tooLong.status).toBe(400);
  expect(ValidationErrorResponse.parse(await tooLong.json()).issues).toEqual([
    expect.objectContaining({ path: 'name' }),
  ]);
  const edited = await patch(admin!.id, { name: 'Site', description: 'New' });
  expect(edited.status).toBe(200);
  // Editing rights do not make the workspace admin a project member: no channel creation.
  expect(ProjectResponseSchema.parse(await edited.json()).canCreateChannel).toBe(false);
  expect(await stand.prisma.project.findUniqueOrThrow({ where: { id: project.id } })).toMatchObject(
    { name: 'Site', description: 'New' },
  );
});

it('lists projects by name, ignoring case, Cyrillic before Latin, then by key', async () => {
  const workspace = WorkspaceResponseSchema.parse(await (await createWorkspace(request)).json());
  // Keys are in the reverse of the expected name order, so ordering by key would fail.
  const projects = [
    { key: 'ZA', name: 'alpha' },
    { key: 'YB', name: 'Beta' },
    { key: 'XC', name: 'charlie' },
    { key: 'WD', name: 'Ёлка' },
    { key: 'VE', name: 'ежи' },
    { key: 'UF', name: 'Жук' },
    // The same name up to case: the key decides.
    { key: 'SAME2', name: 'Same' },
    { key: 'SAME1', name: 'same' },
  ];
  await stand.prisma.project.createMany({
    data: projects.map((project) => ({ ...project, workspaceId: workspace.id })),
  });

  const app = stand.apps[0]!;
  const response = await fetch(`${await app.getUrl()}/api/workspaces/${workspace.slug}/projects`, {
    headers: { authorization: await authorization(app, DEFAULT_AUTHOR_ID) },
  });
  expect(response.status).toBe(200);
  expect(ListProjectsResponseSchema.parse(await response.json()).map(({ name }) => name)).toEqual([
    'ежи',
    'Ёлка',
    'Жук',
    'alpha',
    'Beta',
    'charlie',
    'same',
    'Same',
  ]);
});

describe('project refusals', () => {
  const otherSlug = 'other-team';

  async function projects(
    userId: string | null,
    path = '',
    init: { slug?: string; body?: unknown } = {},
  ): Promise<Response> {
    const app = stand.apps[0]!;
    const url = `${await app.getUrl()}/api/workspaces/${init.slug ?? request.slug}/projects${path}`;
    return fetch(url, {
      method: 'body' in init ? 'POST' : 'GET',
      headers: {
        ...(userId ? { authorization: await authorization(app, userId) } : {}),
        ...('body' in init ? { 'content-type': 'application/json' } : {}),
      },
      ...('body' in init ? { body: JSON.stringify(init.body) } : {}),
    });
  }

  async function setupProject() {
    const workspace = WorkspaceResponseSchema.parse(await (await createWorkspace(request)).json());
    const user = await stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name: 'Other',
        email: 'project-other@users.invalid',
        passwordHash: '!',
      },
    });
    const project = await stand.prisma.project.create({
      data: { workspaceId: workspace.id, key: 'WEB', name: 'Website' },
    });
    return { workspace, user, project };
  }

  it('requires authentication on every project route', async () => {
    await setupProject();
    const responses = await Promise.all([
      projects(null),
      projects(null, '/WEB'),
      projects(null, '', { body: { name: 'Mobile', key: 'MOBILE' } }),
    ]);
    expect(responses.map(({ status }) => status)).toEqual([401, 401, 401]);
    expect(await stand.prisma.project.count()).toBe(1);
  });

  it('answers a workspace outsider with 404, even one left in project_members', async () => {
    const { user, project } = await setupProject();
    await stand.prisma.projectMember.create({
      data: { projectId: project.id, userId: user.id, role: ProjectRole.ADMIN },
    });
    const responses = await Promise.all([
      projects(user.id),
      projects(user.id, '/WEB'),
      projects(user.id, '', { body: { name: 'Mobile', key: 'MOBILE' } }),
    ]);
    expect(responses.map(({ status }) => status)).toEqual([404, 404, 404]);
    expect(await stand.prisma.project.count()).toBe(1);
  });

  it('rejects a deactivated workspace admin at authentication', async () => {
    const { workspace, user } = await setupProject();
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: user.id, role: WsRole.ADMIN },
    });
    await stand.prisma.user.update({ where: { id: user.id }, data: { deactivatedAt: new Date() } });
    const responses = await Promise.all([
      projects(user.id),
      projects(user.id, '/WEB'),
      projects(user.id, '', { body: { name: 'Mobile', key: 'MOBILE' } }),
    ]);
    expect(responses.map(({ status }) => status)).toEqual([401, 401, 401]);
    expect(await stand.prisma.project.count()).toBe(1);
  });

  it('keeps projects inside their workspace and lets two workspaces share a key', async () => {
    const { workspace, user, project } = await setupProject();
    // The other user owns a second workspace and is a plain member of the first one.
    const other = await stand.prisma.workspace.create({
      data: {
        name: 'Other team',
        slug: otherSlug,
        members: { create: { userId: user.id, role: WsRole.OWNER } },
      },
    });
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: user.id, role: WsRole.MEMBER },
    });

    // Owning another workspace opens nothing in this one.
    expect((await projects(user.id, '/WEB')).status).toBe(404);
    expect(await (await projects(user.id)).json()).toEqual([]);
    // The key of a project from the first workspace does not resolve under the second slug.
    expect((await projects(user.id, '/WEB', { slug: otherSlug })).status).toBe(404);
    expect(await (await projects(user.id, '', { slug: otherSlug })).json()).toEqual([]);

    const created = await projects(user.id, '', {
      slug: otherSlug,
      body: { name: 'Their website', key: 'WEB' },
    });
    expect(created.status).toBe(201);
    const theirs = ProjectResponseSchema.parse(await created.json());
    expect(theirs.id).not.toBe(project.id);
    expect(
      await stand.prisma.project.findUniqueOrThrow({ where: { id: theirs.id } }),
    ).toMatchObject({ workspaceId: other.id, key: 'WEB' });
    // The first workspace's owner is not a member of the second one.
    expect((await projects(DEFAULT_AUTHOR_ID, '/WEB', { slug: otherSlug })).status).toBe(404);
  });

  it('lets a workspace admin create a project and ignores fields outside the contract', async () => {
    const { workspace, user } = await setupProject();
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: user.id, role: WsRole.ADMIN },
    });
    const foreignId = randomUUID();
    const response = await projects(user.id, '', {
      body: {
        name: '  Mobile app  ',
        key: 'MOBILE',
        description: '  iOS and Android  ',
        id: foreignId,
        workspaceId: foreignId,
        members: [{ userId: DEFAULT_AUTHOR_ID, role: 'ADMIN' }],
      },
    });
    expect(response.status).toBe(201);
    const project = ProjectResponseSchema.parse(await response.json());
    expect(project).toMatchObject({
      name: 'Mobile app',
      key: 'MOBILE',
      description: 'iOS and Android',
    });
    expect(project.id).not.toBe(foreignId);
    expect(
      await stand.prisma.project.findUniqueOrThrow({ where: { id: project.id } }),
    ).toMatchObject({ workspaceId: workspace.id });
    expect(await stand.prisma.projectMember.findMany({ where: { projectId: project.id } })).toEqual(
      [{ projectId: project.id, userId: user.id, role: ProjectRole.ADMIN }],
    );
  });

  it('answers 409 for a key taken earlier and 400 for invalid fields', async () => {
    await setupProject();
    const taken = await projects(DEFAULT_AUTHOR_ID, '', { body: { name: 'Again', key: 'WEB' } });
    expect(taken.status).toBe(409);
    expect(ProjectKeyConflictResponseSchema.parse(await taken.json()).issues[0]?.path).toBe('key');

    const invalid = [
      { name: 'Mobile', key: 'mobile' },
      { name: '   ', key: 'MOBILE' },
      { name: 'x'.repeat(81), key: 'MOBILE' },
      { name: 'Mobile', key: 'MOBILE', description: 'x'.repeat(1001) },
      { name: 'Mobile\u0000', key: 'MOBILE' },
      { key: 'MOBILE' },
    ];
    for (const body of invalid) {
      const response = await projects(DEFAULT_AUTHOR_ID, '', { body });
      expect(response.status).toBe(400);
      expect(ValidationErrorResponse.safeParse(await response.json()).success).toBe(true);
    }
    expect((await projects(DEFAULT_AUTHOR_ID, '/web')).status).toBe(400);
    expect(await stand.prisma.project.count()).toBe(1);
  });
});

it('preserves existing roles and consumes an invite for only one concurrent joiner', async () => {
  const workspace = WorkspaceResponseSchema.parse(await (await createWorkspace(request)).json());
  const app = stand.apps[0]!;
  const base = `${await app.getUrl()}/api`;
  const created = await fetch(`${base}/workspaces/${workspace.slug}/invites`, {
    method: 'POST',
    headers: { authorization: await authorization(app), 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'ADMIN' }),
  });
  expect(created.status).toBe(201);
  const { token } = CreateInviteResponseSchema.parse(await created.json());
  expect(await stand.prisma.invite.findFirstOrThrow()).toMatchObject({
    tokenHash: createHash('sha256').update(token).digest('hex'),
  });
  const accept = async (userId: string) =>
    fetch(`${base}/invites/accept`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: await authorization(app, userId),
      },
      body: JSON.stringify({ token }),
    });

  const alreadyMember = await accept(DEFAULT_AUTHOR_ID);
  expect(alreadyMember.status).toBe(200);
  expect(await alreadyMember.json()).toEqual({
    workspaceSlug: workspace.slug,
    outcome: 'already_member',
  });
  expect(await stand.prisma.invite.findFirstOrThrow()).toMatchObject({ consumedAt: null });

  const users = await stand.prisma.user.createManyAndReturn({
    data: ['1', '2'].map((n) => ({
      name: `Joiner ${n}`,
      email: `joiner${n}@users.invalid`,
      passwordHash: '!',
      emailVerifiedAt: new Date(),
    })),
  });
  const preview = async () =>
    fetch(`${base}/invites/preview`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: await authorization(app, users[0]!.id),
      },
      body: JSON.stringify({ token }),
    });
  const details = await preview();
  expect(details.status).toBe(200);
  expect(await details.json()).toEqual({
    workspaceName: workspace.name,
    workspaceSlug: workspace.slug,
    role: WsRole.ADMIN,
  });
  const responses = await Promise.all(users.map(({ id }) => accept(id)));
  expect(responses.map(({ status }) => status).sort()).toEqual([200, 410]);
  const winner = responses.findIndex(({ status }) => status === 200);
  expect(await responses[winner]!.json()).toEqual({
    workspaceSlug: workspace.slug,
    outcome: 'joined',
  });
  expect(await responses[1 - winner]!.json()).toMatchObject({ code: 'invite.consumed' });
  expect(
    await stand.prisma.workspaceMember.findMany({ where: { workspaceId: workspace.id } }),
  ).toEqual(
    expect.arrayContaining([
      { workspaceId: workspace.id, userId: DEFAULT_AUTHOR_ID, role: WsRole.OWNER },
      { workspaceId: workspace.id, userId: users[winner]!.id, role: WsRole.ADMIN },
    ]),
  );
  expect(await stand.prisma.workspaceMember.count({ where: { workspaceId: workspace.id } })).toBe(
    2,
  );
  expect((await stand.prisma.invite.findFirstOrThrow()).consumedAt).toBeInstanceOf(Date);
  const consumed = await preview();
  expect(consumed.status).toBe(410);
  expect(await consumed.json()).toMatchObject({ code: 'invite.consumed' });
});

it('revokes workspace access immediately and removes only that workspace’s project memberships', async () => {
  const workspace = WorkspaceResponseSchema.parse(await (await createWorkspace(request)).json());
  const otherWorkspace = WorkspaceResponseSchema.parse(
    await (await createWorkspace({ name: 'Other team', slug: 'other-team' })).json(),
  );
  const member = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: 'Member',
      email: 'removed-member@users.invalid',
      passwordHash: '!',
    },
  });
  await stand.prisma.workspaceMember.createMany({
    data: [workspace.id, otherWorkspace.id].map((workspaceId) => ({
      workspaceId,
      userId: member.id,
      role: WsRole.MEMBER,
    })),
  });
  const createProject = (workspaceId: string) =>
    stand.prisma.project.create({
      data: {
        workspaceId,
        name: 'Website',
        key: 'WEB',
        members: { create: { userId: member.id, role: ProjectRole.MEMBER } },
      },
    });
  const project = await createProject(workspace.id);
  const otherProject = await createProject(otherWorkspace.id);

  const app = stand.apps[0]!;
  const base = `${await app.getUrl()}/api/workspaces`;
  const memberHeaders = { authorization: await authorization(app, member.id) };
  const readWorkspace = (slug: string) => fetch(`${base}/${slug}`, { headers: memberHeaders });
  expect((await readWorkspace(workspace.slug)).status).toBe(200);

  const removal = await fetch(`${base}/${workspace.slug}/members/${member.id}`, {
    method: 'DELETE',
    headers: { authorization: await authorization(app) },
  });
  expect(removal.status).toBe(204);
  expect((await readWorkspace(workspace.slug)).status).toBe(404);
  expect((await readWorkspace(otherWorkspace.slug)).status).toBe(200);
  expect(await removal.text()).toBe('');

  expect(await stand.prisma.workspaceMember.findMany({ where: { userId: member.id } })).toEqual([
    { workspaceId: otherWorkspace.id, userId: member.id, role: WsRole.MEMBER },
  ]);
  expect(await stand.prisma.projectMember.findMany({ where: { userId: member.id } })).toEqual([
    { projectId: otherProject.id, userId: member.id, role: ProjectRole.MEMBER },
  ]);
  expect(await stand.prisma.project.findUnique({ where: { id: project.id } })).not.toBeNull();
});

it('blocks project creation when the creator is removed after the permission check', async () => {
  const workspace = WorkspaceResponseSchema.parse(await (await createWorkspace(request)).json());
  const admin = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: 'Removed admin',
      email: 'removed-admin@users.invalid',
      passwordHash: '!',
    },
  });
  await stand.prisma.workspaceMember.create({
    data: { workspaceId: workspace.id, userId: admin.id, role: WsRole.ADMIN },
  });

  const app = stand.apps[0]!;
  const base = `${await app.getUrl()}/api/workspaces/${workspace.slug}`;
  const repository = app.get(WorkspaceRepository);
  const createProject = repository.createProjectWithAdmin.bind(repository);
  const pendingCreate = vi
    .spyOn(repository, 'createProjectWithAdmin')
    .mockImplementationOnce(async (...args) => {
      const removal = await fetch(`${base}/members/${admin.id}`, {
        method: 'DELETE',
        headers: { authorization: await authorization(app) },
      });
      expect(removal.status).toBe(204);
      return createProject(...args);
    });

  try {
    const response = await fetch(`${base}/projects`, {
      method: 'POST',
      headers: {
        authorization: await authorization(app, admin.id),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'Website', key: 'WEB' }),
    });
    expect(pendingCreate).toHaveBeenCalledOnce();
    expect(response.status).toBe(404);
    expect(await stand.prisma.project.count({ where: { workspaceId: workspace.id } })).toBe(0);
    expect(await stand.prisma.projectMember.count({ where: { userId: admin.id } })).toBe(0);
  } finally {
    pendingCreate.mockRestore();
  }
});

it('blocks project creation when the creator is demoted after the permission check', async () => {
  const workspace = WorkspaceResponseSchema.parse(await (await createWorkspace(request)).json());
  const admin = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: 'Demoted admin',
      email: 'demoted-admin@users.invalid',
      passwordHash: '!',
    },
  });
  await stand.prisma.workspaceMember.create({
    data: { workspaceId: workspace.id, userId: admin.id, role: WsRole.ADMIN },
  });

  const app = stand.apps[0]!;
  const base = `${await app.getUrl()}/api/workspaces/${workspace.slug}`;
  const repository = app.get(WorkspaceRepository);
  const createProject = repository.createProjectWithAdmin.bind(repository);
  const pendingCreate = vi
    .spyOn(repository, 'createProjectWithAdmin')
    .mockImplementationOnce(async (...args) => {
      // Covers removal followed by a new MEMBER invite as well: the row then holds MEMBER.
      const demotion = await fetch(`${base}/members/${admin.id}/role`, {
        method: 'PATCH',
        headers: { authorization: await authorization(app), 'content-type': 'application/json' },
        body: JSON.stringify({ role: WsRole.MEMBER }),
      });
      expect(demotion.status).toBe(200);
      return createProject(...args);
    });

  try {
    const response = await fetch(`${base}/projects`, {
      method: 'POST',
      headers: {
        authorization: await authorization(app, admin.id),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'Website', key: 'WEB' }),
    });
    expect(pendingCreate).toHaveBeenCalledOnce();
    expect(response.status).toBe(403);
    expect(await stand.prisma.project.count({ where: { workspaceId: workspace.id } })).toBe(0);
    expect(await stand.prisma.projectMember.count({ where: { userId: admin.id } })).toBe(0);
  } finally {
    pendingCreate.mockRestore();
  }
});

it('lets an admin remove a member and protects admins and the owner from that admin', async () => {
  const workspace = WorkspaceResponseSchema.parse(await (await createWorkspace(request)).json());
  const users = await stand.prisma.user.createManyAndReturn({
    data: ['acting-admin', 'other-admin', 'regular-member'].map((name) => ({
      name,
      email: `${name}@users.invalid`,
      passwordHash: '!',
      emailVerifiedAt: new Date(),
    })),
  });
  const actor = users.find(({ name }) => name === 'acting-admin')!;
  const otherAdmin = users.find(({ name }) => name === 'other-admin')!;
  const member = users.find(({ name }) => name === 'regular-member')!;
  await stand.prisma.workspaceMember.createMany({
    data: users.map(({ id, name }) => ({
      workspaceId: workspace.id,
      userId: id,
      role: name === 'regular-member' ? WsRole.MEMBER : WsRole.ADMIN,
    })),
  });

  const app = stand.apps[0]!;
  const url = `${await app.getUrl()}/api/workspaces/${workspace.slug}/members`;
  const remove = async (targetId: string, actorId: string) =>
    fetch(`${url}/${targetId}`, {
      method: 'DELETE',
      headers: { authorization: await authorization(app, actorId) },
    });

  expect((await remove(otherAdmin.id, actor.id)).status).toBe(403);
  expect((await remove(DEFAULT_AUTHOR_ID, actor.id)).status).toBe(403);
  expect((await remove(DEFAULT_AUTHOR_ID, DEFAULT_AUTHOR_ID)).status).toBe(403);

  const repository = app.get(WorkspaceRepository);
  const removeMember = repository.removeMember.bind(repository);
  const pendingRemoval = vi
    .spyOn(repository, 'removeMember')
    .mockImplementationOnce(async (...args) => {
      const demotion = await fetch(`${url}/${otherAdmin.id}/role`, {
        method: 'PATCH',
        headers: { authorization: await authorization(app), 'content-type': 'application/json' },
        body: JSON.stringify({ role: WsRole.MEMBER }),
      });
      expect(demotion.status).toBe(200);
      return removeMember(...args);
    });
  try {
    expect((await remove(member.id, otherAdmin.id)).status).toBe(403);
    expect(pendingRemoval).toHaveBeenCalledOnce();
  } finally {
    pendingRemoval.mockRestore();
  }

  expect((await remove(member.id, actor.id)).status).toBe(204);
  const remaining = await stand.prisma.workspaceMember.findMany({
    where: { workspaceId: workspace.id },
  });
  expect(remaining.map(({ userId }) => userId).sort()).toEqual(
    [DEFAULT_AUTHOR_ID, actor.id, otherAdmin.id].sort(),
  );
});

it('denies the next admin-only request after demotion with the same access token', async () => {
  const workspace = WorkspaceResponseSchema.parse(await (await createWorkspace(request)).json());
  const admin = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: 'Admin',
      email: 'demoted-admin@users.invalid',
      passwordHash: '!',
    },
  });
  await stand.prisma.workspaceMember.create({
    data: { workspaceId: workspace.id, userId: admin.id, role: WsRole.ADMIN },
  });
  const app = stand.apps[0]!;
  const base = `${await app.getUrl()}/api/workspaces/${workspace.slug}`;
  const adminAuthorization = await authorization(app, admin.id);
  const createInvite = () =>
    fetch(`${base}/invites`, {
      method: 'POST',
      headers: { authorization: adminAuthorization, 'content-type': 'application/json' },
      body: JSON.stringify({ role: WsRole.MEMBER }),
    });

  expect((await createInvite()).status).toBe(201);

  const changeRole = (
    targetId: string,
    authorizationHeader: string,
    role: WsRole = WsRole.MEMBER,
  ) =>
    fetch(`${base}/members/${targetId}/role`, {
      method: 'PATCH',
      headers: { authorization: authorizationHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ role }),
    });
  const ownerAuthorization = await authorization(app);
  expect((await changeRole(admin.id, adminAuthorization)).status).toBe(403);
  expect((await changeRole(DEFAULT_AUTHOR_ID, adminAuthorization)).status).toBe(403);
  expect((await changeRole(DEFAULT_AUTHOR_ID, ownerAuthorization)).status).toBe(403);

  const demotion = await changeRole(admin.id, ownerAuthorization);
  expect(demotion.status).toBe(200);
  expect(await demotion.json()).toEqual({
    userId: admin.id,
    name: admin.name,
    role: WsRole.MEMBER,
  });
  expect((await createInvite()).status).toBe(403);
  const list = await fetch(`${base}/members`, { headers: { authorization: adminAuthorization } });
  expect(list.status).toBe(200);
  expect(await list.json()).toMatchObject([
    { userId: admin.id, name: admin.name, role: WsRole.MEMBER },
    { userId: DEFAULT_AUTHOR_ID, role: WsRole.OWNER },
  ]);
  expect((await changeRole(admin.id, adminAuthorization, WsRole.ADMIN)).status).toBe(403);
  expect(await stand.prisma.invite.count({ where: { workspaceId: workspace.id } })).toBe(1);

  const promotion = await changeRole(admin.id, ownerAuthorization, WsRole.ADMIN);
  expect(promotion.status).toBe(200);
  expect(await promotion.json()).toEqual({
    userId: admin.id,
    name: admin.name,
    role: WsRole.ADMIN,
  });
  expect((await createInvite()).status).toBe(201);
});

describe('workspace members', () => {
  const json = { 'content-type': 'application/json' };

  /** A workspace owned by the fixture user, plus active users added with the given roles. */
  async function setupMembers(roles: Readonly<Record<string, WsRole | null>>) {
    const workspace = WorkspaceResponseSchema.parse(await (await createWorkspace(request)).json());
    const users: Record<string, string> = {};
    for (const [name, role] of Object.entries(roles)) {
      const user = await stand.prisma.user.create({
        data: {
          emailVerifiedAt: new Date(),
          name,
          email: `${name.toLowerCase()}@users.invalid`,
          passwordHash: '!',
        },
      });
      users[name] = user.id;
      if (role) {
        await stand.prisma.workspaceMember.create({
          data: { workspaceId: workspace.id, userId: user.id, role },
        });
      }
    }
    const app = stand.apps[0]!;
    const base = `${await app.getUrl()}/api/workspaces/${workspace.slug}/members`;
    const changeRole = async (actorId: string, targetId: string, role: string) =>
      fetch(`${base}/${targetId}/role`, {
        method: 'PATCH',
        headers: { ...json, authorization: await authorization(app, actorId) },
        body: JSON.stringify({ role }),
      });
    const roleOf = async (userId: string, workspaceId = workspace.id) =>
      (
        await stand.prisma.workspaceMember.findUnique({
          where: { workspaceId_userId: { workspaceId, userId } },
        })
      )?.role;
    return { workspace, users: (name: string) => users[name]!, app, base, changeRole, roleOf };
  }

  it('lists active members by name with only their ID, name and role', async () => {
    const { users, app, base } = await setupMembers({
      Zoe: WsRole.MEMBER,
      Bob: WsRole.ADMIN,
      Gone: WsRole.MEMBER,
      Outsider: null,
    });
    await stand.prisma.user.update({
      where: { id: users('Gone') },
      data: { deactivatedAt: new Date() },
    });
    await stand.prisma.user.update({ where: { id: DEFAULT_AUTHOR_ID }, data: { name: 'Owner' } });

    const expected = [
      { userId: users('Bob'), name: 'Bob', role: WsRole.ADMIN },
      { userId: DEFAULT_AUTHOR_ID, name: 'Owner', role: WsRole.OWNER },
      { userId: users('Zoe'), name: 'Zoe', role: WsRole.MEMBER },
    ];
    for (const reader of [DEFAULT_AUTHOR_ID, users('Bob'), users('Zoe')]) {
      const list = await fetch(base, {
        headers: { authorization: await authorization(app, reader) },
      });
      expect(list.status).toBe(200);
      // Exact equality: no email, password hash or other user column may reach the list.
      expect(await list.json()).toEqual(expected);
    }

    // A stranger gets the same answer as for an absent workspace; a deactivated member has no session.
    const as = async (userId: string) => ({
      headers: { authorization: await authorization(app, userId) },
    });
    expect((await fetch(base, await as(users('Outsider')))).status).toBe(404);
    expect((await fetch(base, await as(users('Gone')))).status).toBe(401);
    expect((await fetch(base)).status).toBe(401);
  });

  it('refuses role changes from anyone but the owner without changing a role', async () => {
    const { users, base, changeRole, roleOf } = await setupMembers({
      Admin: WsRole.ADMIN,
      Peer: WsRole.ADMIN,
      Member: WsRole.MEMBER,
      Other: WsRole.MEMBER,
      Outsider: null,
    });

    // A stranger learns nothing, not even whether the target is a member.
    expect((await changeRole(users('Outsider'), users('Member'), 'ADMIN')).status).toBe(404);
    expect((await changeRole(users('Outsider'), users('Outsider'), 'ADMIN')).status).toBe(404);

    // A member cannot promote themselves or anyone else, nor demote an admin.
    expect((await changeRole(users('Member'), users('Member'), 'ADMIN')).status).toBe(403);
    expect((await changeRole(users('Member'), users('Other'), 'ADMIN')).status).toBe(403);
    expect((await changeRole(users('Member'), users('Admin'), 'MEMBER')).status).toBe(403);

    // An admin cannot promote a member, demote a fellow admin or step down through this route.
    expect((await changeRole(users('Admin'), users('Member'), 'ADMIN')).status).toBe(403);
    expect((await changeRole(users('Admin'), users('Peer'), 'MEMBER')).status).toBe(403);
    expect((await changeRole(users('Admin'), users('Admin'), 'MEMBER')).status).toBe(403);
    expect((await changeRole(users('Admin'), DEFAULT_AUTHOR_ID, 'ADMIN')).status).toBe(403);

    const anonymous = await fetch(`${base}/${users('Member')}/role`, {
      method: 'PATCH',
      headers: json,
      body: JSON.stringify({ role: 'ADMIN' }),
    });
    expect(anonymous.status).toBe(401);

    expect(await roleOf(DEFAULT_AUTHOR_ID)).toBe(WsRole.OWNER);
    expect(await roleOf(users('Admin'))).toBe(WsRole.ADMIN);
    expect(await roleOf(users('Peer'))).toBe(WsRole.ADMIN);
    expect(await roleOf(users('Member'))).toBe(WsRole.MEMBER);
    expect(await roleOf(users('Other'))).toBe(WsRole.MEMBER);
  });

  it('keeps the owner in place and rejects OWNER as a requested role', async () => {
    const { workspace, users, changeRole, roleOf } = await setupMembers({ Admin: WsRole.ADMIN });
    const owner = DEFAULT_AUTHOR_ID;

    // The only owner can be neither demoted nor replaced: ownership moves by a separate action.
    expect((await changeRole(owner, owner, 'ADMIN')).status).toBe(403);
    expect((await changeRole(owner, owner, 'MEMBER')).status).toBe(403);
    for (const target of [owner, users('Admin')]) {
      const refused = await changeRole(owner, target, 'OWNER');
      expect(refused.status).toBe(400);
      expect(ValidationErrorResponse.parse(await refused.json()).issues).toMatchObject([
        { path: 'role' },
      ]);
    }
    expect((await changeRole(owner, 'not-a-uuid', 'ADMIN')).status).toBe(400);
    // The requested role must differ from the current one.
    expect((await changeRole(owner, users('Admin'), 'ADMIN')).status).toBe(403);

    expect(await roleOf(owner)).toBe(WsRole.OWNER);
    expect(await roleOf(users('Admin'))).toBe(WsRole.ADMIN);
    expect(
      await stand.prisma.workspaceMember.count({
        where: { workspaceId: workspace.id, role: WsRole.OWNER },
      }),
    ).toBe(1);
  });

  it('returns 404 for a target outside this workspace and leaves other workspaces alone', async () => {
    const { users, changeRole, roleOf } = await setupMembers({
      Foreign: null,
      Gone: WsRole.MEMBER,
    });
    const owner = DEFAULT_AUTHOR_ID;
    // The fixture owner is only a member of the second workspace, where Foreign is an admin.
    const other = await stand.prisma.workspace.create({
      data: {
        name: 'Other team',
        slug: 'other-team',
        members: {
          create: [
            { userId: users('Foreign'), role: WsRole.ADMIN },
            { userId: owner, role: WsRole.MEMBER },
          ],
        },
      },
    });
    await stand.prisma.user.update({
      where: { id: users('Gone') },
      data: { deactivatedAt: new Date() },
    });

    expect((await changeRole(owner, users('Foreign'), 'MEMBER')).status).toBe(404);
    expect((await changeRole(owner, randomUUID(), 'ADMIN')).status).toBe(404);
    expect((await changeRole(owner, users('Gone'), 'ADMIN')).status).toBe(404);

    expect(await roleOf(users('Foreign'), other.id)).toBe(WsRole.ADMIN);
    expect(await roleOf(owner, other.id)).toBe(WsRole.MEMBER);
    expect(await roleOf(users('Gone'))).toBe(WsRole.MEMBER);
  });

  it('applies one of two concurrent changes of the same member and refuses the other', async () => {
    const { users, changeRole, roleOf } = await setupMembers({ Member: WsRole.MEMBER });
    const owner = DEFAULT_AUTHOR_ID;

    const statuses = (
      await Promise.all([
        changeRole(owner, users('Member'), 'ADMIN'),
        changeRole(owner, users('Member'), 'ADMIN'),
      ])
    ).map((response) => response.status);

    // The loser either lost the conditional update (409) or already saw the new role (403).
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    expect(statuses.filter((status) => status === 403 || status === 409)).toHaveLength(1);
    expect(await roleOf(users('Member'))).toBe(WsRole.ADMIN);
    expect(await roleOf(owner)).toBe(WsRole.OWNER);
  });

  describe('removal', () => {
    const owner = DEFAULT_AUTHOR_ID;

    async function setupRemoval(roles: Readonly<Record<string, WsRole | null>>) {
      const context = await setupMembers(roles);
      const remove = async (actorId: string | null, targetId: string) =>
        fetch(`${context.base}/${targetId}`, {
          method: 'DELETE',
          headers: actorId ? { authorization: await authorization(context.app, actorId) } : {},
        });
      const memberIds = async (workspaceId = context.workspace.id) =>
        (await stand.prisma.workspaceMember.findMany({ where: { workspaceId } }))
          .map(({ userId }) => userId)
          .sort();
      return { ...context, remove, memberIds };
    }

    it('refuses every removal the access matrix does not allow and removes nobody', async () => {
      const { users, remove, memberIds } = await setupRemoval({
        Admin: WsRole.ADMIN,
        Peer: WsRole.ADMIN,
        Member: WsRole.MEMBER,
        Other: WsRole.MEMBER,
        Gone: WsRole.ADMIN,
        Outsider: null,
      });
      const before = await memberIds();
      await stand.prisma.user.update({
        where: { id: users('Gone') },
        data: { deactivatedAt: new Date() },
      });

      // No session: an anonymous caller and a deactivated admin stop at authentication.
      expect((await remove(null, users('Member'))).status).toBe(401);
      expect((await remove(users('Gone'), users('Member'))).status).toBe(401);

      // A stranger gets the same answer for a member, a non-member and themselves.
      const hidden = await Promise.all([
        remove(users('Outsider'), users('Member')),
        remove(users('Outsider'), owner),
        remove(users('Outsider'), users('Outsider')),
        remove(users('Outsider'), randomUUID()),
      ]);
      expect(hidden.map(({ status }) => status)).toEqual([404, 404, 404, 404]);
      const bodies = await Promise.all(hidden.map((response) => response.json()));
      expect(new Set(bodies.map((body) => JSON.stringify(body))).size).toBe(1);

      // A regular member removes nobody, themselves included: leaving is a separate action.
      for (const target of [users('Other'), users('Admin'), owner, users('Member')]) {
        expect((await remove(users('Member'), target)).status).toBe(403);
      }
      // An admin removes neither a fellow admin, nor the owner, nor themselves.
      for (const target of [users('Peer'), owner, users('Admin')]) {
        expect((await remove(users('Admin'), target)).status).toBe(403);
      }
      // The owner cannot be removed by anyone, the owner included.
      expect((await remove(owner, owner)).status).toBe(403);

      expect((await remove(owner, 'not-a-uuid')).status).toBe(400);
      expect(await memberIds()).toEqual(before);
    });

    it('returns 404 for a target outside this workspace and leaves other workspaces alone', async () => {
      const { users, remove, memberIds } = await setupRemoval({
        Admin: WsRole.ADMIN,
        Foreign: null,
      });
      // The fixture owner is only a member of the second workspace, where Foreign is an admin.
      const other = await stand.prisma.workspace.create({
        data: {
          name: 'Other team',
          slug: 'other-team',
          members: {
            create: [
              { userId: users('Foreign'), role: WsRole.ADMIN },
              { userId: owner, role: WsRole.MEMBER },
            ],
          },
        },
      });
      const before = await memberIds();

      for (const actor of [owner, users('Admin')]) {
        expect((await remove(actor, users('Foreign'))).status).toBe(404);
        expect((await remove(actor, randomUUID())).status).toBe(404);
      }

      expect(await memberIds()).toEqual(before);
      expect(await memberIds(other.id)).toEqual([users('Foreign'), owner].sort());
    });

    it('lets the owner remove an admin and a member, whatever the letter case of the ID', async () => {
      const { workspace, users, remove, memberIds } = await setupRemoval({
        Admin: WsRole.ADMIN,
        Member: WsRole.MEMBER,
      });

      expect((await remove(owner, users('Admin').toUpperCase())).status).toBe(204);
      expect((await remove(owner, users('Member'))).status).toBe(204);
      // A second attempt finds no member any more.
      expect((await remove(owner, users('Member'))).status).toBe(404);

      expect(await memberIds()).toEqual([owner]);
      expect(
        await stand.prisma.workspaceMember.count({
          where: { workspaceId: workspace.id, role: WsRole.OWNER },
        }),
      ).toBe(1);
      // Only the membership goes: the account stays.
      expect(await stand.prisma.user.count({ where: { id: users('Admin') } })).toBe(1);
    });

    it('removes a member once when two removals race and never answers with a server error', async () => {
      const { users, remove, memberIds } = await setupRemoval({
        Admin: WsRole.ADMIN,
        Member: WsRole.MEMBER,
      });

      const statuses = (
        await Promise.all([remove(owner, users('Member')), remove(users('Admin'), users('Member'))])
      ).map((response) => response.status);

      // The loser either waited for the row lock (409) or arrived after the delete (404).
      expect(statuses.filter((status) => status === 204)).toHaveLength(1);
      expect(statuses.filter((status) => status === 404 || status === 409)).toHaveLength(1);
      expect(await memberIds()).toEqual([owner, users('Admin')].sort());
    });

    it('removes an admin whose own removal of a member is in flight, without a deadlock', async () => {
      const { users, remove, memberIds } = await setupRemoval({
        Admin: WsRole.ADMIN,
        Member: WsRole.MEMBER,
      });

      const [ownerRemoval, adminRemoval] = await Promise.all([
        remove(owner, users('Admin')),
        remove(users('Admin'), users('Member')),
      ]);

      expect(ownerRemoval.status).toBe(204);
      // The admin either finished first (204) or had lost the membership by the time of the
      // check: before the transaction (404) or inside it, under the row lock (403).
      expect([204, 403, 404]).toContain(adminRemoval.status);
      const expected = adminRemoval.status === 204 ? [owner] : [owner, users('Member')].sort();
      expect(await memberIds()).toEqual(expected);
    });

    it('lets a removed member come back by a new invite as a plain member without old projects', async () => {
      const { workspace, users, app, base, remove, roleOf } = await setupRemoval({
        Admin: WsRole.ADMIN,
      });
      const project = await stand.prisma.project.create({
        data: {
          workspaceId: workspace.id,
          key: 'WEB',
          name: 'Website',
          members: { create: { userId: users('Admin'), role: ProjectRole.ADMIN } },
        },
      });
      expect((await remove(owner, users('Admin'))).status).toBe(204);

      const api = base.slice(0, base.indexOf('/workspaces/'));
      const invite = await fetch(`${api}/workspaces/${workspace.slug}/invites`, {
        method: 'POST',
        headers: { ...json, authorization: await authorization(app) },
        body: JSON.stringify({ role: WsRole.MEMBER }),
      });
      expect(invite.status).toBe(201);
      const { token } = CreateInviteResponseSchema.parse(await invite.json());
      const accepted = await fetch(`${api}/invites/accept`, {
        method: 'POST',
        headers: { ...json, authorization: await authorization(app, users('Admin')) },
        body: JSON.stringify({ token }),
      });
      expect(accepted.status).toBeLessThan(300);

      // The role comes from the new invite; the old project membership is not restored.
      expect(await roleOf(users('Admin'))).toBe(WsRole.MEMBER);
      expect(await stand.prisma.projectMember.count({ where: { projectId: project.id } })).toBe(0);
      const projects = await fetch(`${api}/workspaces/${workspace.slug}/projects`, {
        headers: { authorization: await authorization(app, users('Admin')) },
      });
      expect(await projects.json()).toEqual([]);
    });
  });
});

it('returns 403 when a regular member tries to create an invitation', async () => {
  const workspace = WorkspaceResponseSchema.parse(await (await createWorkspace(request)).json());
  const member = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: 'Member',
      email: 'member@users.invalid',
      passwordHash: '!',
    },
  });
  await stand.prisma.workspaceMember.create({
    data: { workspaceId: workspace.id, userId: member.id, role: WsRole.MEMBER },
  });
  const app = stand.apps[0]!;
  const response = await fetch(`${await app.getUrl()}/api/workspaces/${workspace.slug}/invites`, {
    method: 'POST',
    headers: {
      authorization: await authorization(app, member.id),
      'content-type': 'application/json',
    },
    body: JSON.stringify({ role: 'MEMBER' }),
  });
  expect(response.status).toBe(403);
  expect(await stand.prisma.invite.count()).toBe(0);
});

it('lets a guest register, sign in and join through the link, which then reads as used', async () => {
  const workspace = WorkspaceResponseSchema.parse(await (await createWorkspace(request)).json());
  const app = stand.apps[0]!;
  const base = `${await app.getUrl()}/api`;
  const json = { 'content-type': 'application/json' };
  const created = await fetch(`${base}/workspaces/${workspace.slug}/invites`, {
    method: 'POST',
    headers: { ...json, authorization: await authorization(app) },
    body: JSON.stringify({ role: 'MEMBER' }),
  });
  const { token } = CreateInviteResponseSchema.parse(await created.json());
  // UL-477: the token travels in the body, never in the path a proxy logs.
  const inviteCall = (route: 'preview' | 'accept', headers: Record<string, string> = {}) =>
    fetch(`${base}/invites/${route}`, {
      method: 'POST',
      headers: { ...json, ...headers },
      body: JSON.stringify({ token }),
    });

  // The guest sees nothing about the invitation until they have an account and a session.
  expect((await inviteCall('preview')).status).toBe(401);
  const credentials = { email: 'guest@example.com', password: 'example-passphrase' };
  const registration = await fetch(`${base}/auth/register`, {
    method: 'POST',
    headers: json,
    body: JSON.stringify({ ...credentials, name: 'Guest', confirmPassword: credentials.password }),
  });
  expect(registration.status).toBe(201);
  // Registering alone neither signs the guest in nor joins the workspace.
  expect(await stand.prisma.workspaceMember.count({ where: { workspaceId: workspace.id } })).toBe(
    1,
  );
  const login = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: json,
    body: JSON.stringify(credentials),
  });
  expect(login.status).toBe(200);
  const { accessToken } = LoginResponseSchema.parse(await login.json());
  const headers = { authorization: `Bearer ${accessToken}` };

  // UL-158: the invite endpoints turn away unconfirmed accounts. The letter's token is a secret
  // the test cannot recover from its hash, so the confirmation is written the way support would.
  await stand.prisma.user.updateMany({
    where: { email: credentials.email },
    data: { emailVerifiedAt: new Date() },
  });

  const preview = await inviteCall('preview', headers);
  expect(preview.status).toBe(200);
  expect(await preview.json()).toEqual({
    workspaceName: workspace.name,
    workspaceSlug: workspace.slug,
    role: 'MEMBER',
  });
  const accept = () => inviteCall('accept', headers);
  const joined = await accept();
  expect(joined.status).toBe(200);
  expect(await joined.json()).toEqual({ workspaceSlug: workspace.slug, outcome: 'joined' });
  expect(
    await stand.prisma.workspaceMember.findFirstOrThrow({
      where: { workspaceId: workspace.id, user: { email: credentials.email } },
    }),
  ).toMatchObject({ role: WsRole.MEMBER });

  // The same person reopening the spent link is told it was used, not let in a second time.
  for (const response of [await inviteCall('preview', headers), await accept()]) {
    expect(response.status).toBe(410);
    expect(await response.json()).toMatchObject({ code: 'invite.consumed' });
  }
  expect(await stand.prisma.workspaceMember.count({ where: { workspaceId: workspace.id } })).toBe(
    2,
  );
});

describe('invite refusals', () => {
  async function setupInvite(role: 'MEMBER' | 'ADMIN' = 'MEMBER') {
    const workspace = WorkspaceResponseSchema.parse(await (await createWorkspace(request)).json());
    const app = stand.apps[0]!;
    const base = `${await app.getUrl()}/api`;
    const create = async (userId: string, inviteRole: string = role) =>
      fetch(`${base}/workspaces/${workspace.slug}/invites`, {
        method: 'POST',
        headers: {
          authorization: await authorization(app, userId),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ role: inviteRole }),
      });
    const created = await create(DEFAULT_AUTHOR_ID);
    expect(created.status).toBe(201);
    const { token } = CreateInviteResponseSchema.parse(await created.json());
    const joiner = await stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name: 'Joiner',
        email: 'joiner@users.invalid',
        passwordHash: '!',
      },
    });
    const headers = { authorization: await authorization(app, joiner.id) };
    // UL-477: the token travels in the body, never in the path a proxy logs.
    const call = (
      route: 'preview' | 'accept',
      inviteToken: string,
      auth: Record<string, string> = headers,
    ) =>
      fetch(`${base}/invites/${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...auth },
        body: JSON.stringify({ token: inviteToken }),
      });
    return {
      workspace,
      joiner,
      create,
      anonymous: (route: 'preview' | 'accept') => call(route, token, {}),
      preview: (inviteToken = token) => call('preview', inviteToken),
      accept: (inviteToken = token) => call('accept', inviteToken),
    };
  }

  it.each([
    ['invite.expired', { expiresAt: new Date(Date.now() - 1_000) }],
    ['invite.revoked', { revokedAt: new Date() }],
  ])('answers 410 with %s on preview and accept', async (code, data) => {
    const { workspace, preview, accept } = await setupInvite();
    await stand.prisma.invite.updateMany({ data });

    for (const response of [await preview(), await accept()]) {
      expect(response.status).toBe(410);
      expect(await response.json()).toMatchObject({ code });
    }
    expect(await stand.prisma.workspaceMember.count({ where: { workspaceId: workspace.id } })).toBe(
      1,
    );
    expect(await stand.prisma.invite.findFirstOrThrow()).toMatchObject({ consumedAt: null });
  });

  it('answers 404 for an unknown token on preview and accept', async () => {
    const { preview, accept } = await setupInvite();

    for (const response of [await preview('unknown-token'), await accept('unknown-token')]) {
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ code: 'invite.not_found' });
    }
  });

  it('requires authentication for preview and acceptance without changing the invite', async () => {
    const { workspace, anonymous, preview } = await setupInvite();

    expect((await anonymous('preview')).status).toBe(401);
    expect((await anonymous('accept')).status).toBe(401);
    expect((await preview()).status).toBe(200);
    expect(await stand.prisma.invite.findFirstOrThrow()).toMatchObject({ consumedAt: null });
    expect(await stand.prisma.workspaceMember.count({ where: { workspaceId: workspace.id } })).toBe(
      1,
    );
  });

  it('rejects a deactivated user at authentication and keeps the link alive', async () => {
    const { workspace, joiner, accept } = await setupInvite();
    await stand.prisma.user.update({
      where: { id: joiner.id },
      data: { deactivatedAt: new Date() },
    });

    expect((await accept()).status).toBe(401);
    expect(await stand.prisma.workspaceMember.count({ where: { workspaceId: workspace.id } })).toBe(
      1,
    );
    expect(await stand.prisma.invite.findFirstOrThrow()).toMatchObject({ consumedAt: null });
  });

  it('hides the workspace from an outsider and limits an admin to member invites', async () => {
    const { workspace, joiner, create } = await setupInvite();

    expect((await create(joiner.id)).status).toBe(404);

    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: joiner.id, role: WsRole.ADMIN },
    });
    expect((await create(joiner.id, 'ADMIN')).status).toBe(403);
    expect((await create(joiner.id, 'OWNER')).status).toBe(400);
    expect(await stand.prisma.invite.count()).toBe(1);
    expect((await create(joiner.id, 'MEMBER')).status).toBe(201);
  });
});

async function createWorkspace(body: unknown, authenticated = true): Promise<Response> {
  const [app] = stand.apps;
  return fetch(`${await app!.getUrl()}/api/workspaces`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(authenticated ? { authorization: await authorization(app!) } : {}),
    },
    body: JSON.stringify(body),
  });
}

describe('POST /api/workspaces', () => {
  it('creates a workspace and gives the authenticated creator the OWNER role', async () => {
    const response = await createWorkspace({ ...request, name: '  My team  ' });

    expect(response.status).toBe(201);
    const workspace = WorkspaceResponseSchema.parse(await response.json());
    expect(workspace).toMatchObject(request);
    expect(await stand.prisma.workspaceMember.findMany()).toEqual([
      { workspaceId: workspace.id, userId: DEFAULT_AUTHOR_ID, role: WsRole.OWNER },
    ]);
  });

  it('returns 401 without an access token', async () => {
    const response = await createWorkspace(request, false);

    expect(response.status).toBe(401);
    expect(await stand.prisma.workspace.count()).toBe(0);
  });

  it('returns a field error for a reserved slug', async () => {
    const response = await createWorkspace({ ...request, slug: 'create' });

    expect(response.status).toBe(400);
    const error = ValidationErrorResponse.parse(await response.json());
    expect(error.issues.map(({ path }) => path)).toEqual(['slug']);
    expect(await stand.prisma.workspace.count()).toBe(0);
  });

  it('creates one workspace and one owner when two requests use the same slug', async () => {
    const responses = await Promise.all([createWorkspace(request), createWorkspace(request)]);

    expect(responses.map(({ status }) => status).sort()).toEqual([201, 409]);
    const conflict = responses.find(({ status }) => status === 409)!;
    expect(WorkspaceSlugConflictResponseSchema.parse(await conflict.json()).issues).toEqual([
      { path: 'slug', code: 'workspace.slug_taken', message: 'This slug is already taken' },
    ]);
    expect(await stand.prisma.workspace.count()).toBe(1);
    expect(await stand.prisma.workspaceMember.count()).toBe(1);
  });

  it('creates no workspace for an account that does not exist', async () => {
    const repository = stand.apps[0]!.get(WorkspaceRepository);

    await expect(
      repository.createWithOwner(CreateWorkspaceRequestSchema.parse(request), randomUUID()),
    ).rejects.toMatchObject({ status: 401 });
    expect(await stand.prisma.workspace.count()).toBe(0);
  });
});

describe('GET /api/workspaces', () => {
  it('lists only spaces the authenticated user belongs to', async () => {
    const created = await createWorkspace(request);
    expect(created.status).toBe(201);
    const workspace = WorkspaceResponseSchema.parse(await created.json());
    const otherUser = await stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name: 'Other user',
        email: 'other@users.invalid',
        passwordHash: '!',
      },
    });
    const app = stand.apps[0]!;
    const url = `${await app.getUrl()}/api/workspaces`;

    const ownerList = await fetch(url, { headers: { authorization: await authorization(app) } });
    expect(ownerList.status).toBe(200);
    expect(ListWorkspacesResponseSchema.parse(await ownerList.json())).toEqual([workspace]);

    const otherList = await fetch(url, {
      headers: { authorization: await authorization(app, otherUser.id) },
    });
    expect(otherList.status).toBe(200);
    expect(ListWorkspacesResponseSchema.parse(await otherList.json())).toEqual([]);

    expect((await fetch(url)).status).toBe(401);
  });
});

describe('GET /api/workspaces/:slug', () => {
  it('serves members and returns the same 404 for a foreign or missing workspace', async () => {
    const created = await createWorkspace(request);
    expect(created.status).toBe(201);
    const workspace = WorkspaceResponseSchema.parse(await created.json());
    const otherUser = await stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name: 'Other user',
        email: 'other@users.invalid',
        passwordHash: '!',
      },
    });
    const app = stand.apps[0]!;
    const baseUrl = `${await app.getUrl()}/api/workspaces`;
    const url = `${baseUrl}/${workspace.slug}`;
    const otherHeaders = { authorization: await authorization(app, otherUser.id) };

    const owner = await fetch(url, { headers: { authorization: await authorization(app) } });
    expect(owner.status).toBe(200);
    expect(await owner.json()).toEqual({
      ...workspace,
      role: WsRole.OWNER,
      canCreateProject: true,
      aiEnabled: true,
    });

    const foreign = await fetch(url, { headers: otherHeaders });
    const missing = await fetch(`${baseUrl}/missing-workspace`, { headers: otherHeaders });
    expect(foreign.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(await foreign.json()).toEqual(await missing.json());

    expect((await fetch(url)).status).toBe(401);
    expect((await fetch(`${baseUrl}/create`, { headers: otherHeaders })).status).toBe(400);

    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: otherUser.id, role: WsRole.MEMBER },
    });
    const member = await fetch(url, { headers: otherHeaders });
    expect(member.status).toBe(200);
    expect(await member.json()).toEqual({
      ...workspace,
      role: WsRole.MEMBER,
      canCreateProject: false,
      aiEnabled: true,
    });

    // The admin switches the assistant off: the next read says so.
    await stand.prisma.systemSetting.create({ data: { key: 'ai.enabled', value: false } });
    await app.get(SettingsService).reload();
    const switched = await fetch(url, { headers: otherHeaders });
    expect(await switched.json()).toMatchObject({ aiEnabled: false });
  });
});

describe('PATCH /api/workspaces/:slug', () => {
  async function patchWorkspace(slug: string, userId: string | null, body: unknown) {
    const app = stand.apps[0]!;
    return fetch(`${await app.getUrl()}/api/workspaces/${slug}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        ...(userId ? { authorization: await authorization(app, userId) } : {}),
      },
      body: JSON.stringify(body),
    });
  }

  async function setupWorkspace() {
    const workspace = WorkspaceResponseSchema.parse(await (await createWorkspace(request)).json());
    const makeUser = async (name: string, role: WsRole | null) => {
      const user = await stand.prisma.user.create({
        data: {
          emailVerifiedAt: new Date(),
          name,
          email: `${name.toLowerCase()}@users.invalid`,
          passwordHash: '!',
        },
      });
      if (role) {
        await stand.prisma.workspaceMember.create({
          data: { workspaceId: workspace.id, userId: user.id, role },
        });
      }
      return user;
    };
    return { workspace, makeUser };
  }

  it('lets the owner and an admin rename the workspace', async () => {
    const { workspace, makeUser } = await setupWorkspace();
    const admin = await makeUser('Renamer-Admin', WsRole.ADMIN);

    const byOwner = await patchWorkspace(workspace.slug, DEFAULT_AUTHOR_ID, {
      name: '  Renamed team  ',
    });
    expect(byOwner.status).toBe(200);
    expect(WorkspaceResponseSchema.parse(await byOwner.json())).toEqual({
      ...workspace,
      name: 'Renamed team',
    });

    const byAdmin = await patchWorkspace(workspace.slug, admin.id, { name: 'Admin team' });
    expect(byAdmin.status).toBe(200);
    expect(
      await stand.prisma.workspace.findUniqueOrThrow({ where: { id: workspace.id } }),
    ).toMatchObject({ name: 'Admin team', slug: workspace.slug });
  });

  it('answers 403 to a member and 404 to an outsider without changing the name', async () => {
    const { workspace, makeUser } = await setupWorkspace();
    const member = await makeUser('Ws-Member', WsRole.MEMBER);
    const outsider = await makeUser('Ws-Outsider', null);

    const body = { name: 'New name' };
    expect((await patchWorkspace(workspace.slug, member.id, body)).status).toBe(403);

    const foreign = await patchWorkspace(workspace.slug, outsider.id, body);
    const missing = await patchWorkspace('missing-workspace', outsider.id, body);
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual(await missing.json());

    expect(
      await stand.prisma.workspace.findUniqueOrThrow({ where: { id: workspace.id } }),
    ).toMatchObject({ name: workspace.name });
  });

  it('rejects invalid names and a slug field with 400, and an anonymous call with 401', async () => {
    const { workspace } = await setupWorkspace();
    for (const body of [
      { name: '   ' },
      { name: 'x'.repeat(81) },
      { name: 'No\0way' },
      { name: 'New name', slug: 'other-slug' },
      {},
    ]) {
      const response = await patchWorkspace(workspace.slug, DEFAULT_AUTHOR_ID, body);
      expect(response.status).toBe(400);
      expect(ValidationErrorResponse.safeParse(await response.json()).success).toBe(true);
    }
    expect((await patchWorkspace(workspace.slug, null, { name: 'New' })).status).toBe(401);
    expect(
      await stand.prisma.workspace.findUniqueOrThrow({ where: { id: workspace.id } }),
    ).toMatchObject({ name: workspace.name });
  });

  it('blocks the rename when the admin is demoted after the permission check', async () => {
    const { workspace, makeUser } = await setupWorkspace();
    const admin = await makeUser('Demoted-Renamer', WsRole.ADMIN);
    const app = stand.apps[0]!;
    const repository = app.get(WorkspaceRepository);
    const updateWorkspace = repository.updateWorkspace.bind(repository);
    const pendingUpdate = vi
      .spyOn(repository, 'updateWorkspace')
      .mockImplementationOnce(async (...args) => {
        await stand.prisma.workspaceMember.update({
          where: { workspaceId_userId: { workspaceId: workspace.id, userId: admin.id } },
          data: { role: WsRole.MEMBER },
        });
        return updateWorkspace(...args);
      });
    try {
      const response = await patchWorkspace(workspace.slug, admin.id, {
        name: 'Must not be saved',
      });
      expect(pendingUpdate).toHaveBeenCalledOnce();
      expect(response.status).toBe(403);
      expect(
        await stand.prisma.workspace.findUniqueOrThrow({ where: { id: workspace.id } }),
      ).toMatchObject({ name: workspace.name });
    } finally {
      pendingUpdate.mockRestore();
    }
  });

  it('answers 404 to the rename when the admin is removed after the permission check', async () => {
    const { workspace, makeUser } = await setupWorkspace();
    const admin = await makeUser('Removed-Renamer', WsRole.ADMIN);
    const app = stand.apps[0]!;
    const repository = app.get(WorkspaceRepository);
    const updateWorkspace = repository.updateWorkspace.bind(repository);
    const pendingUpdate = vi
      .spyOn(repository, 'updateWorkspace')
      .mockImplementationOnce(async (...args) => {
        await stand.prisma.workspaceMember.delete({
          where: { workspaceId_userId: { workspaceId: workspace.id, userId: admin.id } },
        });
        return updateWorkspace(...args);
      });
    try {
      const response = await patchWorkspace(workspace.slug, admin.id, {
        name: 'Must not be saved',
      });
      expect(pendingUpdate).toHaveBeenCalledOnce();
      expect(response.status).toBe(404);
      expect(
        await stand.prisma.workspace.findUniqueOrThrow({ where: { id: workspace.id } }),
      ).toMatchObject({ name: workspace.name });
    } finally {
      pendingUpdate.mockRestore();
    }
  });
});
