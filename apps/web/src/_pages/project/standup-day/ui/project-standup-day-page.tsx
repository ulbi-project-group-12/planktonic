import { notFound } from 'next/navigation';
import { ProjectKey, StandupLocalDate } from '@app/contracts';
import { isAiPanelEnabled } from '@/shared/config';
import { StandupDay } from './standup-day';

interface ProjectStandupDayPageProps {
  params: Promise<{ workspaceSlug: string; projectKey: string; localDate: string }>;
}

/** One standup day of a project (UL-375): a malformed key or date is a 404 before any request. */
export async function ProjectStandupDayPage({ params }: ProjectStandupDayPageProps) {
  const { workspaceSlug, projectKey, localDate } = await params;
  if (!ProjectKey.safeParse(projectKey).success || !StandupLocalDate.safeParse(localDate).success) {
    notFound();
  }
  return (
    <StandupDay
      workspaceSlug={workspaceSlug}
      projectKey={projectKey}
      localDate={localDate}
      aiAssistant={isAiPanelEnabled(process.env.AI_PANEL_ENABLED)}
    />
  );
}
