import { Reflector } from '@nestjs/core';
import type { PlatformPermission } from './platform-permissions.js';

// These checks need only the actor and the workspace ID.
type WorkspaceRoutePermission =
  | 'workspace.read'
  | 'workspace.update'
  | 'workspace.member.list'
  | 'workspace.leave'
  | 'project.create';

export type RouteAccess =
  | { kind: 'authenticated' }
  | { kind: 'permission'; permission: 'workspace.create' }
  | {
      kind: 'workspace';
      permission: WorkspaceRoutePermission;
      param?: string;
    }
  /**
   * A platform admin route (ADR-0007 §2): 404 to anyone without the permission, then 403 without
   * 2FA, then 403 without an open Admin Mode (§4). `adminMode: 'optional'` lifts only the last
   * check, and only for the routes that open, show and close the mode itself.
   */
  | { kind: 'platform'; permission: PlatformPermission; adminMode?: 'optional' };

export const AccessMetadata = Reflector.createDecorator<RouteAccess>();
