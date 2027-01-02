'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { useAdminHidden } from '@/entities/platform-admin';
import {
  type AdminSettings200,
  type AdminSettings200SettingsItem as SystemSetting,
  getAdminSettingsQueryKey,
  getApiIssues,
  hasApiStatus,
  isApiError,
  useAdminUpdateSetting,
  useApiErrorText,
} from '@/shared/api';
import { Alert, Button, Chip, Field, Modal, Textarea, Typography } from '@/shared/ui';
import { draftChanged, draftFor, draftToValue, type SettingDraft } from './setting-draft';
import { destructionWarning } from './setting-risk';
import { SettingControl, SettingReadOnlyValue } from './setting-control';

const REASON_MIN_LENGTH = 3;

/** Marks a saved draft to survive the cache update that `onSuccess` writes. */
function mergeSetting(key: string, next: SystemSetting) {
  return (previous: AdminSettings200 | undefined) =>
    previous && {
      settings: previous.settings.map((item) => (item.key === key ? next : item)),
    };
}

/**
 * One registry row: key + description on the left, the editor on the right. Editable rows
 * keep a local draft — Save becomes visible once it differs from the saved value. Keys
 * flagged `requiresReason` confirm in a modal (the destructive ones per ADR-0007 §5):
 * the reason is written to the audit journal. Env-locked keys render read-only.
 */
export function SettingRow({ setting }: { setting: SystemSetting }) {
  const t = useTranslations('admin.settings');
  const tCommon = useTranslations('common');
  const apiErrorText = useApiErrorText();
  const queryClient = useQueryClient();
  const update = useAdminUpdateSetting();

  // The row is remounted by `key={key:version}` on every saved change, which resets the draft.
  const [draft, setDraft] = useState<SettingDraft>(() => draftFor(setting));
  const [fieldError, setFieldError] = useState<string>();
  const [rowError, setRowError] = useState<string>();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const hidden = useAdminHidden();
  const [reason, setReason] = useState('');
  const [modalError, setModalError] = useState<string>();
  /** i18n key of the consequence warning; null — the reason-only variant of the modal. */
  const [warning, setWarning] = useState<string | null>(null);

  const descriptionKey = `descriptions.${setting.key}` as Parameters<typeof t>[0];
  // A setting nothing reads cannot be saved either (the api answers 409 settings.not_applied),
  // so the editor is read-only like an env-locked one.
  const readOnly = setting.readOnly || setting.lockedByEnv || setting.secret || setting.notApplied;
  const dirty = !readOnly && draftChanged(draft, setting);

  const closeConfirm = () => {
    setConfirmOpen(false);
    setReason('');
    setModalError(undefined);
  };

  const save = async (reasonText?: string) => {
    const parsed = draftToValue(draft);
    if (!parsed.ok) {
      setFieldError(parsed.error === 'json' ? t('invalidJson') : t('invalidNumber'));
      return;
    }
    try {
      const next = await update.mutateAsync({
        key: setting.key,
        data: { value: parsed.value, ...(reasonText ? { reason: reasonText } : {}) },
      });
      // A registry read that started before the PUT must not land after it with the old value.
      await queryClient.cancelQueries({ queryKey: getAdminSettingsQueryKey() });
      queryClient.setQueryData(getAdminSettingsQueryKey(), mergeSetting(setting.key, next));
      closeConfirm();
      setFieldError(undefined);
      setRowError(undefined);
    } catch (error) {
      if (hasApiStatus(error, 400)) {
        const [issue] = getApiIssues(error);
        const text = issue ? apiErrorText(issue) : apiErrorText(error);
        if (confirmOpen) {
          setModalError(text);
        } else {
          setFieldError(text);
        }
        return;
      }
      if (hasApiStatus(error, 409)) {
        // The key became env-locked (or is ENV-only): re-read the registry.
        setRowError(apiErrorText(error));
        void queryClient.invalidateQueries({ queryKey: getAdminSettingsQueryKey() });
        return;
      }
      const text = isApiError(error) ? apiErrorText(error) : tCommon('errors.network');
      if (confirmOpen) {
        setModalError(text);
      } else {
        setRowError(text);
      }
    }
  };

  const onSaveClick = () => {
    setFieldError(undefined);
    setRowError(undefined);
    const parsed = draftToValue(draft);
    if (!parsed.ok) {
      setFieldError(parsed.error === 'json' ? t('invalidJson') : t('invalidNumber'));
      return;
    }
    if (setting.requiresReason) {
      setWarning(destructionWarning(setting, parsed.value));
      setConfirmOpen(true);
      return;
    }
    void save();
  };

  const onConfirm = () => {
    const trimmed = reason.trim();
    if (trimmed.length < REASON_MIN_LENGTH) {
      setModalError(t('reasonTooShort'));
      return;
    }
    setModalError(undefined);
    void save(trimmed);
  };

  return (
    <li className="flex flex-col gap-3 border-t border-line py-4 first:border-t-0 first:pt-0 last:pb-0 desktop-s:flex-row desktop-s:items-start desktop-s:justify-between">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <Typography as="h3" size="body-s" weight="700" className="font-mono text-caption">
            {setting.key}
          </Typography>
          {setting.lockedByEnv || setting.storage === 'ENV' ? (
            <Chip palette="info" fill="subtle">
              {setting.env ? t('envLockedVar', { name: setting.env }) : t('envLocked')}
            </Chip>
          ) : null}
          {setting.secret ? (
            <Chip palette="warning" fill="subtle">
              {t('secret')}
            </Chip>
          ) : null}
          {setting.notApplied ? (
            <Chip palette="warning" fill="subtle">
              {t('notApplied')}
            </Chip>
          ) : null}
          {setting.source === 'db' ? <Chip fill="neutral">{t('overridden')}</Chip> : null}
        </div>
        <Typography size="micro-s" color="text-secondary">
          {t.has(descriptionKey)
            ? t(descriptionKey)
            : // A key added to the api registry later shows the api's English text until then.
              setting.description}
        </Typography>
        {setting.notApplied ? (
          <Typography size="micro-s" color="text-secondary">
            {t('notAppliedHint')}
          </Typography>
        ) : null}
        {setting.notApplied && setting.source === 'db' ? (
          <Typography size="micro-s" color="text-secondary">
            {t('notAppliedStored')}
          </Typography>
        ) : null}
      </div>

      <div className="flex w-full shrink-0 flex-col gap-2 desktop-s:w-80">
        {readOnly ? (
          <SettingReadOnlyValue setting={setting} />
        ) : (
          <Field error={fieldError}>
            <SettingControl
              setting={setting}
              draft={draft}
              onChange={(next) => {
                setDraft(next);
                setFieldError(undefined);
              }}
              disabled={update.isPending}
              invalid={fieldError !== undefined}
            />
          </Field>
        )}
        {dirty ? (
          <div className="flex items-center gap-2">
            <Button size="s" onClick={onSaveClick} disabled={update.isPending}>
              {tCommon('actions.save')}
            </Button>
            <Button
              size="s"
              variant="secondary"
              onClick={() => {
                setDraft(draftFor(setting));
                setFieldError(undefined);
              }}
              disabled={update.isPending}
            >
              {tCommon('actions.cancel')}
            </Button>
          </div>
        ) : null}
        {rowError ? (
          <Alert palette="danger" title={t('saveFailed')} description={rowError} />
        ) : null}
      </div>

      <Modal
        isShown={confirmOpen && !hidden}
        // While the PUT runs the dialog stays: its answer (an error, a retry) belongs here.
        onClose={() => {
          if (!update.isPending) closeConfirm();
        }}
        title={t('confirmTitle')}
        primaryAction={{
          label: t('confirmApply'),
          palette: warning ? 'danger' : 'primary',
          disabled: update.isPending,
          onClick: onConfirm,
        }}
        secondaryAction={{
          label: tCommon('actions.cancel'),
          disabled: update.isPending,
          onClick: closeConfirm,
        }}
      >
        <div className="flex flex-col gap-4">
          <Typography size="body-s" color="text-secondary">
            {t('confirmNote')}
          </Typography>
          {warning ? (
            <Alert
              palette="warning"
              title={t('warningTitle')}
              description={t(warning as Parameters<typeof t>[0])}
            />
          ) : null}
          {modalError ? (
            <Alert palette="danger" title={t('saveFailed')} description={modalError} />
          ) : null}
          <Field label={t('reason')} hint={t('reasonHint')} required>
            <Textarea
              value={reason}
              onChange={(event) => {
                setReason(event.target.value);
                setModalError(undefined);
              }}
              placeholder={t('reasonPlaceholder')}
              rows={3}
            />
          </Field>
        </div>
      </Modal>
    </li>
  );
}
