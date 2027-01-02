'use client';

import { useTranslations } from 'next-intl';
import type { StandupGetSettings200 } from '@/shared/api';
import { cn } from '@/shared/lib';
import { Modal, Typography, WaitingNote } from '@/shared/ui';
import type { StandupPart, StandupParts, StandupSchedule } from '../model/drafts';

export interface StandupConflict {
  /** What both have changed. */
  parts: readonly StandupPart[];
  mine: StandupParts;
  /** Of the schedule, which fields are the person's own. */
  ownTimes: Record<keyof StandupSchedule, boolean>;
  theirs: StandupParts;
  channels: StandupGetSettings200['channels'];
}

interface Piece {
  key: string;
  text: string;
  isOwn: boolean;
}

interface StandupConflictDialogProps {
  conflict: StandupConflict | undefined;
  isShown: boolean;
  /**
   * The settings are not confirmed since a reconnect: only what the person has changed themselves
   * is in view, as in the form, and nothing is sent.
   */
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
  /** The text in pieces, and of each whether it is the person's own. */
  const piecesOf = (part: StandupPart, side: 'mine' | 'theirs'): Piece[] => {
    if (!conflict) return [];
    const isMine = side === 'mine';
    const { enabled, channelId, schedule, questions } = conflict[side];
    if (part === 'enabled') {
      return [{ key: part, text: enabled ? t('conflict.on') : t('conflict.off'), isOwn: isMine }];
    }
    if (part === 'channelId') {
      const channel = conflict.channels.find(({ id }) => id === channelId);
      // Never the person's own: also the one they have chosen may be closed by now.
      return [
        { key: part, text: channel ? `# ${channel.name}` : t('channelHidden'), isOwn: false },
      ];
    }
    if (part === 'questions') {
      return questions.map(({ rowKey, text, isTyped }, index) => ({
        key: rowKey,
        text: `${index === 0 ? '' : '\n'}${String(index + 1)}. ${text.trim()}`,
        isOwn: isMine && isTyped,
      }));
    }
    const days = [...schedule.days]
      .sort((a, b) => a - b)
      .map((day) => t(`weekdays.${String(day)}` as 'weekdays.1'));
    const { ownTimes } = conflict;
    return [
      { key: 'days', text: days.join(', '), isOwn: isMine && ownTimes.days },
      { key: 'localTime', text: ` · ${schedule.localTime}`, isOwn: isMine && ownTimes.localTime },
      { key: 'tz', text: ` · ${schedule.tz}`, isOwn: isMine && ownTimes.tz },
    ];
  };
  const version = (label: string, pieces: Piece[]) => (
    <div>
      <Typography as="p" size="caption" color="text-secondary">
        {label}
      </Typography>
      <Typography as="p" size="body-s" className="wrap-anywhere whitespace-pre-wrap">
        {pieces.map(({ key, text, isOwn }) => (
          // Hidden in its place: the window does not change its height.
          <span key={key} className={cn(isWaiting && !isOwn && 'invisible')}>
            {text}
          </span>
        ))}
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
            {version(t('conflict.theirs'), piecesOf(part, 'theirs'))}
            {version(t('conflict.mine'), piecesOf(part, 'mine'))}
          </section>
        ))}
        <WaitingNote isShown={isWaiting}>{tCommon('saveWaitsForPage')}</WaitingNote>
      </div>
    </Modal>
  );
}
