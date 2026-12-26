'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { useAdminHidden } from '@/entities/platform-admin';
import {
  getAdminAuditQueryKey,
  getAdminSettingsQueryKey,
  getApiIssues,
  hasApiStatus,
  isApiError,
  useAdminRestoreSetting,
  useApiErrorText,
} from '@/shared/api';
import { Alert, Field, Modal, Textarea, Typography } from '@/shared/ui';
import type { AuditEntry } from '../model/audit-groups';

interface RestoreModalProps {
  /** The journal row to restore; null closes the modal. */
  entry: AuditEntry | null;
  onClose: () => void;
}

/**
 * "Restore value" (UL-546): writes the row's `before` state back via
 * `POST /admin/settings/restore`. A reason is optional per the contract but required
 * for requiresReason keys — the api's `settings.reason_required` lands in the modal.
 */
export function RestoreModal({ entry, onClose }: RestoreModalProps) {
  const t = useTranslations('admin.journal');
  const tCommon = useTranslations('common');
  const apiErrorText = useApiErrorText();
  const queryClient = useQueryClient();
  const restore = useAdminRestoreSetting();
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string>();
  const hidden = useAdminHidden();

  // While the restore runs the dialog cannot close: its answer must not land in the next one.
  const close = () => {
    if (restore.isPending) return;
    setReason('');
    setError(undefined);
    onClose();
  };

  const submit = async () => {
    if (!entry) return;
    const trimmed = reason.trim();
    if (trimmed.length > 0 && trimmed.length < 3) {
      setError(t('restore.reasonTooShort'));
      return;
    }
    setError(undefined);
    try {
      await restore.mutateAsync({
        data: { auditId: entry.id, ...(trimmed ? { reason: trimmed } : {}) },
      });
      // The journal gains a settings.restore row; the settings page's cached value changed.
      void queryClient.invalidateQueries({ queryKey: getAdminAuditQueryKey() });
      void queryClient.invalidateQueries({ queryKey: getAdminSettingsQueryKey() });
      setReason('');
      setError(undefined);
      onClose();
    } catch (cause) {
      if (hasApiStatus(cause, 400)) {
        const [issue] = getApiIssues(cause);
        setError(issue ? apiErrorText(issue) : apiErrorText(cause));
      } else {
        setError(isApiError(cause) ? apiErrorText(cause) : tCommon('errors.network'));
      }
    }
  };

  return (
    <Modal
      isShown={entry !== null && !hidden}
      onClose={close}
      title={t('restore.title')}
      primaryAction={{
        label: t('restore.submit'),
        disabled: restore.isPending,
        onClick: () => void submit(),
      }}
      secondaryAction={{
        label: tCommon('actions.cancel'),
        disabled: restore.isPending,
        onClick: close,
      }}
    >
      <div className="flex flex-col gap-4">
        <Typography size="body-s" color="text-secondary">
          {t('restore.text', { key: entry?.targetId ?? '' })}
        </Typography>
        {error ? <Alert palette="danger" title={t('restore.failed')} description={error} /> : null}
        <Field label={t('restore.reason')} hint={t('restore.reasonHint')}>
          <Textarea
            value={reason}
            onChange={(event) => {
              setReason(event.target.value);
              setError(undefined);
            }}
            rows={3}
          />
        </Field>
      </div>
    </Modal>
  );
}
