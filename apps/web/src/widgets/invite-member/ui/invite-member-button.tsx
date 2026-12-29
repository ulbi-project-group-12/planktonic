'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button, type ButtonVariant } from '@/shared/ui/button';
import { invitableRoles, type WorkspaceRole } from '../model/roles';
import { InviteMemberDialog } from './invite-member-dialog';

interface InviteMemberButtonProps {
  workspaceSlug: string;
  /** Role of the current user in this workspace; members see no button (ADR-0002 §2). */
  inviterRole: WorkspaceRole;
  variant?: ButtonVariant;
}

/** "Invite" trigger: hidden for MEMBER, opens the invite dialog for OWNER/ADMIN. */
export function InviteMemberButton({
  workspaceSlug,
  inviterRole,
  variant,
}: InviteMemberButtonProps) {
  const t = useTranslations('members.invite');
  const [open, setOpen] = useState(false);
  if (invitableRoles(inviterRole).length === 0) return null;
  return (
    <>
      <Button
        type="button"
        variant={variant}
        onClick={() => {
          setOpen(true);
        }}
      >
        {t('button')}
      </Button>
      <InviteMemberDialog
        isShown={open}
        onClose={() => {
          setOpen(false);
        }}
        workspaceSlug={workspaceSlug}
        inviterRole={inviterRole}
      />
    </>
  );
}
