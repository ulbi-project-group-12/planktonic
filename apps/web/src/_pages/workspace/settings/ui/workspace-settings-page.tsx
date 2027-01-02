import { getTranslations } from 'next-intl/server';
import { Typography } from '@/shared/ui/typography';
import { WorkspaceAiSection } from './workspace-ai-section';
import { WorkspaceRenameSection } from './workspace-rename-section';

interface WorkspaceSettingsPageProps {
  params: Promise<{ workspaceSlug: string }>;
}

export async function WorkspaceSettingsPage({ params }: WorkspaceSettingsPageProps) {
  const { workspaceSlug } = await params;
  const t = await getTranslations('workspace.settings');

  return (
    <main className="mx-auto flex min-h-full w-full max-w-3xl flex-col gap-6 p-6 desktop-s:p-8">
      <div className="flex flex-col gap-1">
        <Typography as="h1" size="h3">
          {t('title')}
        </Typography>
        <Typography as="p" size="body-s" color="text-secondary">
          {t('subtitle')}
        </Typography>
      </div>
      <WorkspaceRenameSection workspaceSlug={workspaceSlug} />
      <WorkspaceAiSection workspaceSlug={workspaceSlug} />
    </main>
  );
}
