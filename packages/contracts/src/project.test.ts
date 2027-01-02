import { describe, expect, it } from 'vitest';
import {
  AddProjectMemberRequestSchema,
  ChangeProjectMemberRoleRequestSchema,
  CreateProjectRequestSchema,
  PROJECT_DESCRIPTION_MAX_LENGTH,
  ProjectKey,
  ProjectKeyConflictResponseSchema,
  ProjectMemberParamsSchema,
  PROJECT_EXPECTED_VALUES_MAX,
  ProjectMemberSchema,
  ProjectRoleSchema,
  ProjectVersionConflictResponseSchema,
  UpdateProjectRequestSchema,
} from './project.js';

describe('ProjectKey', () => {
  it.each(['WEB', 'AB', 'MOBILE2', 'A1B2C3D4E5'])('accepts %s', (key) => {
    expect(ProjectKey.safeParse(key).success).toBe(true);
  });

  it.each([
    ['lowercase', 'web'],
    ['create lowercase', 'create'],
    ['single letter', 'W'],
    ['starts with digit', '1WEB'],
    ['eleven characters', 'ABCDEFGHIJK'],
    ['hyphen', 'WE-B'],
    ['empty', ''],
  ])('rejects %s', (_, key) => {
    expect(ProjectKey.safeParse(key).success).toBe(false);
  });
});

describe('CreateProjectRequestSchema', () => {
  it('trims the name and defaults an omitted description to an empty string', () => {
    expect(CreateProjectRequestSchema.parse({ name: '  Сайт  ', key: 'WEB' })).toEqual({
      name: 'Сайт',
      key: 'WEB',
      description: '',
    });
  });

  it.each([
    { name: ' ' },
    { key: 'web' },
    { description: 'x'.repeat(PROJECT_DESCRIPTION_MAX_LENGTH + 1) },
    { description: 'text\u0000' },
  ])('rejects invalid project fields', (fields) => {
    expect(
      CreateProjectRequestSchema.safeParse({ name: 'Сайт', key: 'WEB', ...fields }).success,
    ).toBe(false);
  });
});

describe('UpdateProjectRequestSchema', () => {
  it('trims editable fields and accepts an explicitly cleared description', () => {
    expect(UpdateProjectRequestSchema.parse({ name: '  Новый сайт  ', description: ' ' })).toEqual({
      name: 'Новый сайт',
      description: '',
    });
  });

  it.each([
    { name: 'Сайт' },
    { description: '' },
    { name: 'Сайт', expected: { name: ['Старый'] } },
    { name: 'Сайт', description: '', expected: {} },
    { name: 'Сайт', description: '', expected: { description: ['', 'Описание'] } },
  ])('takes any of the two fields, with or without the values expected: %j', (body) => {
    expect(UpdateProjectRequestSchema.parse(body)).toEqual(body);
  });

  it('keeps an expected value as it is: it is compared with the stored text', () => {
    const body = { name: 'Сайт', expected: { name: [' Старый  сайт '] } };
    expect(UpdateProjectRequestSchema.parse(body)).toEqual(body);
  });

  it.each([
    ['no field', {}, ''],
    ['only expected values', { expected: { name: ['Сайт'] } }, ''],
    ['a project key', { name: 'Сайт', key: 'SITE' }, ''],
    ['an empty name', { name: ' ' }, 'name'],
    ['null for a field', { name: 'Сайт', description: null }, 'description'],
    [
      'an expected value of a field that is not sent',
      { name: 'Сайт', expected: { description: ['x'] } },
      'expected.description',
    ],
    ['an empty list', { name: 'Сайт', expected: { name: [] } }, 'expected.name'],
    [
      'too many expected values',
      {
        name: 'Сайт',
        expected: { name: Array.from({ length: PROJECT_EXPECTED_VALUES_MAX + 1 }, String) },
      },
      'expected.name',
    ],
    ['an unknown expected field', { name: 'Сайт', expected: { key: ['WEB'] } }, 'expected'],
  ])('rejects %s', (_what, body, path) => {
    const { error } = UpdateProjectRequestSchema.safeParse(body);
    expect(error?.issues.map((issue) => issue.path.join('.'))).toContain(path);
  });
});

it('a conflict of project texts carries the stored project', () => {
  const conflict = {
    statusCode: 409,
    code: 'project.version_conflict',
    message: 'Changed',
    error: 'Conflict',
    project: {
      id: '0198e99f-5b4d-7b3f-b58f-0e675c870001',
      key: 'WEB',
      name: 'Сайт',
      description: '',
      canCreateChannel: true,
    },
  };
  expect(ProjectVersionConflictResponseSchema.parse(conflict)).toEqual(conflict);
  expect(
    ProjectVersionConflictResponseSchema.safeParse({ ...conflict, project: undefined }).success,
  ).toBe(false);
  expect(
    ProjectVersionConflictResponseSchema.safeParse({ ...conflict, code: 'task.version_conflict' })
      .success,
  ).toBe(false);
});

it('requires a key field issue for a project key conflict', () => {
  const error = {
    statusCode: 409,
    code: 'project.key_taken',
    message: 'Key taken',
    error: 'Conflict',
  };
  expect(
    ProjectKeyConflictResponseSchema.safeParse({
      ...error,
      issues: [{ path: 'key', code: 'project.key_taken', message: 'Taken' }],
    }).success,
  ).toBe(true);
  expect(
    ProjectKeyConflictResponseSchema.safeParse({
      ...error,
      issues: [{ path: 'name', code: 'project.key_taken', message: 'Taken' }],
    }).success,
  ).toBe(false);
});

const validUserId = '0193b3a0-7c1e-7000-8000-000000000001';

describe('AddProjectMemberRequestSchema', () => {
  it('accepts a valid UUIDv7 userId', () => {
    expect(AddProjectMemberRequestSchema.parse({ userId: validUserId })).toEqual({
      userId: validUserId,
    });
  });

  it('rejects a missing or invalid userId', () => {
    expect(AddProjectMemberRequestSchema.safeParse({}).success).toBe(false);
    expect(AddProjectMemberRequestSchema.safeParse({ userId: 'nope' }).success).toBe(false);
    expect(AddProjectMemberRequestSchema.safeParse({ userId: null }).success).toBe(false);
  });
});

describe('ProjectMemberSchema', () => {
  it('accepts a member with a null avatar and MEMBER role', () => {
    expect(
      ProjectMemberSchema.parse({
        userId: validUserId,
        name: 'Ada',
        avatarUrl: null,
        role: 'MEMBER',
      }),
    ).toEqual({ userId: validUserId, name: 'Ada', avatarUrl: null, role: 'MEMBER' });
  });

  it('rejects a missing role or a non-ProjectRole value', () => {
    expect(
      ProjectMemberSchema.safeParse({
        userId: validUserId,
        name: 'Ada',
        avatarUrl: null,
      }).success,
    ).toBe(false);
    expect(
      ProjectMemberSchema.safeParse({
        userId: validUserId,
        name: 'Ada',
        avatarUrl: null,
        role: 'OWNER',
      }).success,
    ).toBe(false);
  });

  it('is the same shape the list and add responses use', () => {
    expect(ProjectRoleSchema.enum).toEqual(ProjectMemberSchema.shape.role.enum);
  });
});

describe('ProjectMemberParamsSchema', () => {
  it('accepts a workspace slug, project key and uuidv7 user id', () => {
    expect(
      ProjectMemberParamsSchema.parse({
        slug: 'my-team',
        key: 'WEB',
        userId: validUserId,
      }),
    ).toEqual({ slug: 'my-team', key: 'WEB', userId: validUserId });
  });

  it.each([
    ['missing userId', { slug: 'my-team', key: 'WEB' }],
    ['invalid userId', { slug: 'my-team', key: 'WEB', userId: 'nope' }],
    ['invalid key', { slug: 'my-team', key: 'web', userId: validUserId }],
    ['invalid slug', { slug: 'My Team', key: 'WEB', userId: validUserId }],
  ])('rejects %s', (_, params) => {
    expect(ProjectMemberParamsSchema.safeParse(params).success).toBe(false);
  });
});

describe('ChangeProjectMemberRoleRequestSchema', () => {
  it.each(['ADMIN', 'MEMBER'])('accepts %s', (role) => {
    expect(ChangeProjectMemberRoleRequestSchema.parse({ role })).toEqual({ role });
  });

  it.each([
    ['OWNER role', { role: 'OWNER' }],
    ['missing role', {}],
    ['unknown role', { role: 'GUEST' }],
    ['extra field', { role: 'ADMIN', note: 'x' }],
  ])('rejects %s', (_, body) => {
    expect(ChangeProjectMemberRoleRequestSchema.safeParse(body).success).toBe(false);
  });
});
