'use client';

import { useWorkspaceGetBySlug } from '@/shared/api';
import { ActiveInvitesSection } from './active-invites-section';

export function WorkspaceInviteManagement({ workspaceSlug }: { workspaceSlug: string }) {
  const { data } = useWorkspaceGetBySlug(workspaceSlug);
  if (data?.role !== 'OWNER' && data?.role !== 'ADMIN') return null;

  return <ActiveInvitesSection workspaceSlug={workspaceSlug} />;
}
