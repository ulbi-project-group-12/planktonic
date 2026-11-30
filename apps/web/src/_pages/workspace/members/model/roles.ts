import type { WorkspaceRole } from '@app/contracts';

/** Display labels for workspace roles (ADR-0002 WsRole values). */
export const WORKSPACE_ROLE_LABEL: Record<WorkspaceRole, string> = {
  MEMBER: 'Участник',
  ADMIN: 'Админ',
  OWNER: 'Владелец',
};
