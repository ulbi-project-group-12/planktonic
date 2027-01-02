'use client';

import { useTranslations } from 'next-intl';
import type { StandupGetSettings200 } from '@/shared/api';
import { cn } from '@/shared/lib';
import { Modal, Typography, WaitingNote } from '@/shared/ui';
import type { StandupPart, StandupParts } from '../model/drafts';

export interface StandupConflict {
  /** What both have changed. */
  parts: readonly StandupPart[];
  mine: StandupParts;
  theirs: StandupParts;
  channels: StandupGetSettings200['channels'];
}

interface StandupConflictDialogProps {
  conflict: StandupConflict | undefined;
  isShown: boolean;
  /** The settings are not confirmed since a reconnect: theirs are hidden, and nothing is sent. */
  isWaiting: boolean;
  onSaveMine: () => void;
  onKeepTheirs: () => void;
  /** Back to the form, with nothing decided. */
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
}

/**
 * Asks whose settings stay when the person and a colleague have changed the same part (UL-1042), as
 * the project settings do. A window, so the answer to Save moves nothing in the form (UL-836).
 */
export function StandupConflictDialog({
  conflict,
  isShown,
  isWaiting,
  onSaveMine,
  onKeepTheirs,
  onClose,
  onCloseAutoFocus,
}: StandupConflictDialogProps) {
  const t = useTranslations('project.standups');
  const tCommon = useTranslations('common.actions');
  const nameOf: Record<StandupPart, string> = {
    enabled: t('enabled'),
    channelId: t('channel'),
    schedule: t('conflict.schedule'),
    questions: t('questions'),
  };
  const textOf = (part: StandupPart, { enabled, channelId, schedule, questions }: StandupParts) => {
    if (part === 'enabled') return enabled ? t('conflict.on') : t('conflict.off');
    if (part === 'channelId') {
      const channel = conflict?.channels.find(({ id }) => id === channelId);
      return channel ? `# ${channel.name}` : t('channelHidden');
    }
    if (part === 'questions') {
      return questions.map(({ text }, index) => `${String(index + 1)}. ${text.trim()}`).join('\n');
    }
    const days = [...schedule.days]
      .sort((a, b) => a - b)
      .map((day) => t(`weekdays.${String(day)}` as 'weekdays.1'));
    return [days.join(', '), schedule.localTime, schedule.tz].join(' · ');
  };
  const version = (label: string, text: string, isConcealed = false) => (
    <div>
      <Typography as="p" size="caption" color="text-secondary">
        {label}
      </Typography>
      <Typography
        as="p"
        size="body-s"
        className={cn('wrap-anywhere whitespace-pre-wrap', isConcealed && 'invisible')}
      >
        {text}
      </Typography>
    </div>
  );
  return (
    <Modal
      isShown={isShown}
      onClose={onClose}
      onCloseAutoFocus={onCloseAutoFocus}
      title={t('conflict.title')}
      size="m"
      primaryAction={{ label: t('conflict.saveMine'), disabled: isWaiting, onClick: onSaveMine }}
      secondaryAction={{
        label: t('conflict.keepTheirs'),
        disabled: isWaiting,
        onClick: onKeepTheirs,
      }}
    >
      <div className="flex flex-col gap-4">
        <Typography as="p" size="body-s">
          {t('conflict.hint')}
        </Typography>
        {conflict?.parts.map((part) => (
          <section key={part} aria-label={nameOf[part]} className="flex flex-col gap-2">
            <Typography as="h3" size="body-s" className="font-bold">
              {nameOf[part]}
            </Typography>
            {version(t('conflict.theirs'), textOf(part, conflict.theirs), isWaiting)}
            {version(t('conflict.mine'), textOf(part, conflict.mine))}
          </section>
        ))}
        <WaitingNote isShown={isWaiting}>{tCommon('saveWaitsForPage')}</WaitingNote>
      </div>
    </Modal>
  );
}
