import { getTranslations } from 'next-intl/server';
import { Typography } from '@/shared/ui/typography';
import { SavedMessagesList } from './saved-messages-list';

interface SavedMessagesPageProps {
  params: Promise<{ workspaceSlug: string }>;
}

/** The workspace's "Saved" section (UL-250): the user's own saved messages, newest first. */
export async function SavedMessagesPage({ params }: SavedMessagesPageProps) {
  const { workspaceSlug } = await params;
  const t = await getTranslations('chat.saved');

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
      <SavedMessagesList workspaceSlug={workspaceSlug} />
    </main>
  );
}
