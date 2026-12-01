import { describe, expect, it } from 'vitest';
import { ASSIGNABLE_ROLES, canChangeMemberRole } from './permissions';

describe('canChangeMemberRole (ADR-0002 §2 workspace.member.role.change)', () => {
  it('lets the workspace owner change ADMIN and MEMBER rows', () => {
    expect(canChangeMemberRole('OWNER', 'ADMIN')).toBe(true);
    expect(canChangeMemberRole('OWNER', 'MEMBER')).toBe(true);
  });

  it('keeps the owner row read-only for every viewer', () => {
    expect(canChangeMemberRole('OWNER', 'OWNER')).toBe(false);
    expect(canChangeMemberRole('ADMIN', 'OWNER')).toBe(false);
    expect(canChangeMemberRole('MEMBER', 'OWNER')).toBe(false);
  });

  it('gives admin and member viewers a read-only list', () => {
    expect(canChangeMemberRole('ADMIN', 'MEMBER')).toBe(false);
    expect(canChangeMemberRole('ADMIN', 'ADMIN')).toBe(false);
    expect(canChangeMemberRole('MEMBER', 'MEMBER')).toBe(false);
    expect(canChangeMemberRole('MEMBER', 'ADMIN')).toBe(false);
  });

  it('is read-only while the viewer role is still loading', () => {
    expect(canChangeMemberRole(undefined, 'MEMBER')).toBe(false);
    expect(canChangeMemberRole(undefined, 'ADMIN')).toBe(false);
    expect(canChangeMemberRole(undefined, 'OWNER')).toBe(false);
  });
});

describe('ASSIGNABLE_ROLES', () => {
  it('offers ADMIN and MEMBER but never OWNER', () => {
    expect(ASSIGNABLE_ROLES).toEqual(['ADMIN', 'MEMBER']);
    expect(ASSIGNABLE_ROLES).not.toContain('OWNER');
  });
});
