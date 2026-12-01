import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { getTranslations } from 'next-intl/server';
import { Typography } from '@/shared/ui/typography';
import { WorkspaceInviteAction } from './workspace-invite-action';

interface WorkspaceDashboardPageProps {
  params: Promise<{ workspaceSlug: string }>;
}

export async function WorkspaceDashboardPage({ params }: WorkspaceDashboardPageProps) {
  const { workspaceSlug } = await params;
  const t = await getTranslations('workspace.dashboard');

  return (
    <main className="mx-auto flex min-h-[calc(100svh-4rem)] max-w-2xl flex-col justify-center gap-4 p-8">
      <Typography as="h1" size="h3">
        {t('title', { product: PRODUCT_DISPLAY_NAME })}
      </Typography>
      <Typography as="p" color="text-secondary">
        {t('address', { slug: workspaceSlug })}
      </Typography>
      <WorkspaceInviteAction workspaceSlug={workspaceSlug} />
    </main>
  );
}
