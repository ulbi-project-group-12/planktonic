import type { PlatformRole } from '../../generated/prisma/enums.js';

const PLATFORM_ADMIN = 'PLATFORM_ADMIN' satisfies PlatformRole;

/**
 * The platform level of ADR-0007 §2: "platform role → permissions", static like the workspace
 * table of ADR-0003. Code checks a permission, never the role itself (P-6). Tickets that add
 * admin routes add their rows here; `PLATFORM_ADMIN` holds every one for now.
 */
export const platformRoles = {
  /** Open, show and close Admin Mode for the own session (UL-544). */
  'platform.admin_mode': [PLATFORM_ADMIN],
  'platform.settings.read': [PLATFORM_ADMIN],
  'platform.settings.write': [PLATFORM_ADMIN],
  'platform.audit.read': [PLATFORM_ADMIN],
  'platform.users.read': [PLATFORM_ADMIN],
  'platform.users.manage': [PLATFORM_ADMIN],
  'platform.workspaces.read': [PLATFORM_ADMIN],
  'platform.workspaces.manage': [PLATFORM_ADMIN],
  'platform.queues.manage': [PLATFORM_ADMIN],
  'platform.impersonate': [PLATFORM_ADMIN],
} as const satisfies Record<`platform.${string}`, readonly PlatformRole[]>;

export type PlatformPermission = keyof typeof platformRoles;

/**
 * How a platform route answers this caller (ADR-0007 §2, in that order): `hidden` without a
 * platform role or the permission — the route answers 404 like one that does not exist (P-4);
 * `two_factor_required` for a role holder without 2FA; `admin_mode_required` while the session has
 * no open Admin Mode (§4); `granted` otherwise.
 */
export type PlatformAccess = 'granted' | 'hidden' | 'two_factor_required' | 'admin_mode_required';
