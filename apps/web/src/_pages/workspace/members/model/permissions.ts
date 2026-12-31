import type { WorkspaceRole } from '@app/contracts';

/**
 * Roles the change-role menu may offer — OWNER is never assignable: ownership is
 * transferred by a separate atomic action (ADR-0002 §2 note, UL-151 contract).
 */
export const ASSIGNABLE_ROLES = ['ADMIN', 'MEMBER'] as const satisfies readonly WorkspaceRole[];

/** A role the menu may assign — matches the UL-151 request body (OWNER excluded). */
export type AssignableRole = (typeof ASSIGNABLE_ROLES)[number];

/**
 * The `workspace.member.role.change` row of the ADR-0002 §2 matrix: only the workspace
 * OWNER changes roles, and only on ADMIN or MEMBER rows — the owner row and every
 * non-owner viewer are read-only. The api enforces the same rule server-side; the UI
 * mirrors it to hide the control instead of letting the request fail.
 */
export function canChangeMemberRole(
  viewerRole: WorkspaceRole | undefined,
  targetRole: WorkspaceRole,
): boolean {
  return viewerRole === 'OWNER' && (targetRole === 'ADMIN' || targetRole === 'MEMBER');
}

/**
 * The api lists a blocked member only to whoever may remove them (UL-1106), so the mark is the
 * right. A blocked owner is listed too, but nobody removes an owner: a platform admin hands the
 * workspace over.
 */
export function canRemoveBlockedMember(member: { role: WorkspaceRole; blocked?: true }): boolean {
  return member.blocked === true && member.role !== 'OWNER';
}
