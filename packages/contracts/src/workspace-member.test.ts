import { expect, it } from 'vitest';
import {
  ChangeWorkspaceMemberRoleRequestSchema,
  ListWorkspaceMembersResponseSchema,
  MemberListQuerySchema,
  WorkspaceMemberParamsSchema,
} from './workspace-member.js';

const userId = '019a8f00-0000-7000-8000-000000000004';

it('includes owners in the list and excludes OWNER from role changes', () => {
  const members = [{ userId, name: 'Ada', role: 'OWNER' }];
  expect(ListWorkspaceMembersResponseSchema.parse(members)).toEqual(members);
  expect(ChangeWorkspaceMemberRoleRequestSchema.safeParse({ role: 'OWNER' }).success).toBe(false);
});

it.each(['MEMBER', 'ADMIN'])('accepts %s as a requested role', (role) => {
  expect(ChangeWorkspaceMemberRoleRequestSchema.parse({ role })).toEqual({ role });
});

it('identifies the target member by workspace slug and user UUID', () => {
  const params = { slug: 'my-team', userId };
  expect(WorkspaceMemberParamsSchema.parse(params)).toEqual(params);
  expect(WorkspaceMemberParamsSchema.safeParse({ ...params, userId: 'ada' }).success).toBe(false);
});

it('reads includeBlocked as a flag that is off unless asked for (UL-1106)', () => {
  expect(MemberListQuerySchema.parse({})).toEqual({});
  expect(MemberListQuerySchema.parse({ includeBlocked: 'true' })).toEqual({ includeBlocked: true });
  expect(MemberListQuerySchema.parse({ includeBlocked: 'false' })).toEqual({
    includeBlocked: false,
  });
  expect(MemberListQuerySchema.safeParse({ includeBlocked: '1' }).success).toBe(false);
});

it('has the blocked mark only as true', () => {
  const member = { userId, name: 'Ada', role: 'MEMBER' };
  expect(ListWorkspaceMembersResponseSchema.safeParse([{ ...member, blocked: true }]).success).toBe(
    true,
  );
  expect(
    ListWorkspaceMembersResponseSchema.safeParse([{ ...member, blocked: false }]).success,
  ).toBe(false);
});
