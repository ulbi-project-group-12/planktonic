import { describe, expect, it } from 'vitest';
import {
  AddProjectMemberRequestSchema,
  ChangeProjectMemberRoleRequestSchema,
  CreateProjectRequestSchema,
  PROJECT_DESCRIPTION_MAX_LENGTH,
  ProjectKey,
  ProjectKeyConflictResponseSchema,
  ProjectMemberParamsSchema,
  ProjectMemberSchema,
  ProjectRoleSchema,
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

  it('rejects an omitted description and a project key in the request body', () => {
    expect(UpdateProjectRequestSchema.safeParse({ name: 'Новый сайт' }).success).toBe(false);
    expect(
      UpdateProjectRequestSchema.safeParse({ name: 'Новый сайт', description: '', key: 'SITE' })
        .success,
    ).toBe(false);
  });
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
