'use client';

import { useTranslations } from 'next-intl';
import type { ProjectTexts } from '@/entities/project';
import { cn } from '@/shared/lib';
import { Modal, Typography, WaitingNote } from '@/shared/ui';

export interface ProjectConflict {
  key: keyof ProjectTexts;
  mine: string;
  theirs: string;
}

interface ProjectConflictDialogProps {
  conflicts: readonly ProjectConflict[];
  isShown: boolean;
  /** The project is not confirmed since a reconnect: their text is hidden, and nothing is sent. */
  isWaiting: boolean;
  onSaveMine: () => void;
  onKeepTheirs: () => void;
  /** Back to the form, with nothing decided. */
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
}

/**
 * Asks whose text stays when the person and a colleague have changed the same one (UL-1127). A
 * window, so the answer to Save moves nothing in the form (UL-836).
 */
export function ProjectConflictDialog({
  conflicts,
  isShown,
  isWaiting,
  onSaveMine,
  onKeepTheirs,
  onClose,
  onCloseAutoFocus,
}: ProjectConflictDialogProps) {
  const t = useTranslations('project.edit.conflict');
  const tForm = useTranslations('project.form');
  const tCommon = useTranslations('common.actions');
  const version = (label: string, text: string, isConcealed = false) => (
    <div>
      <Typography as="p" size="caption" color="text-secondary">
        {label}
      </Typography>
      <Typography
        as="p"
        size="body-s"
        color={text === '' ? 'text-secondary' : undefined}
        className={cn('wrap-anywhere whitespace-pre-wrap', isConcealed && 'invisible')}
      >
        {text === '' ? t('empty') : text}
      </Typography>
    </div>
  );
  return (
    <Modal
      isShown={isShown}
      onClose={onClose}
      onCloseAutoFocus={onCloseAutoFocus}
      title={t('title')}
      size="m"
      primaryAction={{ label: t('saveMine'), disabled: isWaiting, onClick: onSaveMine }}
      secondaryAction={{ label: t('keepTheirs'), disabled: isWaiting, onClick: onKeepTheirs }}
    >
      <div className="flex flex-col gap-4">
        <Typography as="p" size="body-s">
          {t('hint')}
        </Typography>
        {conflicts.map(({ key, mine, theirs }) => (
          <section key={key} aria-label={tForm(key)} className="flex flex-col gap-2">
            <Typography as="h3" size="body-s" className="font-bold">
              {tForm(key)}
            </Typography>
            {version(t('theirs'), theirs, isWaiting)}
            {version(t('mine'), mine)}
          </section>
        ))}
        <WaitingNote isShown={isWaiting}>{tCommon('saveWaitsForPage')}</WaitingNote>
      </div>
    </Modal>
  );
}
