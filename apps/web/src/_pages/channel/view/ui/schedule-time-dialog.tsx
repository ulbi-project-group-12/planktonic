'use client';

import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { Input, Modal, WaitingNote } from '@/shared/ui';
import {
  fromLocalInputValue,
  isValidSendAt,
  schedulePresetTime,
  toLocalInputValue,
} from '../model/scheduled-messages';

interface ScheduleTimeDialogProps {
  isShown: boolean;
  title: string;
  confirmLabel: string;
  /** The time the picker opens on; an hour from now when absent or already past. */
  initial?: Date;
  pending?: boolean;
  /** The time can no longer be set; the dialog can still be closed. */
  confirmDisabled?: boolean;
  /** Nothing is scheduled for now (UL-1120). Given, the dialog keeps a place for the reason. */
  isWaiting?: boolean;
  /** The server's refusal, if the last attempt failed. */
  error?: string;
  onConfirm: (sendAt: Date) => void;
  onClose: () => void;
}

/**
 * Picks a custom send time in the browser's time zone (UL-201): the author's own "Friday at
 * 18:00". The dialog checks the server's rule (future, at most a year ahead) before sending.
 */
export function ScheduleTimeDialog(props: ScheduleTimeDialogProps) {
  // Remounted on every open, so the picker starts from `initial` each time.
  return props.isShown ? <ScheduleTimeForm {...props} /> : null;
}

function ScheduleTimeForm({
  title,
  confirmLabel,
  initial,
  pending = false,
  confirmDisabled = false,
  isWaiting,
  error,
  onConfirm,
  onClose,
}: ScheduleTimeDialogProps) {
  const t = useTranslations('chat.schedule');
  const tCommon = useTranslations('common.actions');
  const tComposer = useTranslations('chat.composer');
  const [value, setValue] = useState(() => {
    const now = new Date();
    return toLocalInputValue(
      initial !== undefined && initial > now ? initial : schedulePresetTime('in1Hour', now),
    );
  });
  const [invalid, setInvalid] = useState(false);
  const message = invalid ? t('invalidTime') : error;

  return (
    <Modal
      isShown
      onClose={() => {
        if (!pending) onClose();
      }}
      title={title}
      primaryAction={{
        label: confirmLabel,
        disabled: pending || confirmDisabled || isWaiting,
        onClick: () => {
          const picked = fromLocalInputValue(value);
          const valid = picked !== null && isValidSendAt(picked, new Date());
          setInvalid(!valid);
          if (picked && valid) onConfirm(picked);
        },
      }}
      secondaryAction={{ label: tCommon('cancel'), disabled: pending, onClick: onClose }}
    >
      <Input
        type="datetime-local"
        label={t('timeLabel')}
        value={value}
        status={message ? 'error' : 'default'}
        message={message}
        hint={t('timeZoneHint')}
        onChange={(event) => {
          setValue(event.target.value);
          setInvalid(false);
        }}
      />
      {isWaiting === undefined ? null : (
        <WaitingNote isShown={isWaiting}>{tComposer('sendWaitsForPage')}</WaitingNote>
      )}
    </Modal>
  );
}
