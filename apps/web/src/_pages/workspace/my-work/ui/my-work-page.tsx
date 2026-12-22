import { getTranslations } from 'next-intl/server';
import { Typography } from '@/shared/ui/typography';
import { MyMentionsSection } from './my-mentions-section';
import { MyTasksSection } from './my-tasks-section';

interface MyWorkPageProps {
  params: Promise<{ workspaceSlug: string }>;
}

/**
 * The workspace's "My work" section, a list of personal groups: the caller's own tasks across every
 * project of the workspace (UL-310), then the messages that mention them (UL-311). Review requests
 * (UL-339) join as a further section later.
 */
export async function MyWorkPage({ params }: MyWorkPageProps) {
  const { workspaceSlug } = await params;
  const t = await getTranslations('task.myWork');

  return (
    <main className="mx-auto flex min-h-full w-full max-w-5xl flex-col gap-6 p-6 desktop-s:p-8">
      <div className="flex flex-col gap-1">
        <Typography as="h1" size="h3">
          {t('title')}
        </Typography>
        <Typography as="p" size="body-s" color="text-secondary">
          {t('subtitle')}
        </Typography>
      </div>
      <MyTasksSection workspaceSlug={workspaceSlug} />
      <MyMentionsSection workspaceSlug={workspaceSlug} />
    </main>
  );
}
