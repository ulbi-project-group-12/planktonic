'use client';

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useWorkspaceGetBySlug } from '@/shared/api';
import { routes } from '@/shared/config';
import { InviteMemberButton } from '@/widgets/invite-member';

export function WorkspaceInviteAction({ workspaceSlug }: { workspaceSlug: string }) {
  const t = useTranslations('members.activeInvites');
  const { data } = useWorkspaceGetBySlug(workspaceSlug);
  const role = data?.role;
  if (role !== 'OWNER' && role !== 'ADMIN') return null;

  return (
    <div className="flex flex-col items-center gap-3 self-center">
      <InviteMemberButton workspaceSlug={workspaceSlug} inviterRole={role} />
      {/* The only way from the app to the list of links that still work (UL-149). */}
      <Link
        href={routes.workspaceMembers(workspaceSlug)}
        className="text-body-s text-brand-text hover:underline"
      >
        {t('title')}
      </Link>
    </div>
  );
}
