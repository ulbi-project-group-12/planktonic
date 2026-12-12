'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { isApiError, useApiErrorText } from '@/shared/api';
import { Alert, Button, Field, Input, Modal, Skeleton, Typography } from '@/shared/ui';
import {
  useDisableTwoFactor,
  useRegenerateRecoveryCodes,
  useTwoFactorStatus,
} from '../api/two-factor';
import { PasskeysSection } from './passkeys-section';
import { TwoFactorSetupWizard } from './two-factor-setup-wizard';

type ConfirmAction = 'disable' | 'regenerate';

/** Security settings (UL-161): the compact status card plus the guided TOTP setup wizard. */
export function SecuritySettingsPage() {
  const t = useTranslations('account.security');
  const tCommon = useTranslations('common');
  const apiErrorText = useApiErrorText();
  const status = useTwoFactorStatus();
  const disableTwoFactor = useDisableTwoFactor();
  const regenerateCodes = useRegenerateRecoveryCodes();
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardCodes, setWizardCodes] = useState<string[]>();
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);
  const [password, setPassword] = useState('');
  const [factorCode, setFactorCode] = useState('');
  const [modalError, setModalError] = useState<string>();

  const closeConfirmAction = () => {
    setConfirmAction(null);
    setPassword('');
    setFactorCode('');
    setModalError(undefined);
  };

  const submitConfirmAction = async () => {
    if (!confirmAction || !password || !factorCode.trim()) return;
    setModalError(undefined);
    const body = { password, code: factorCode.trim() };
    try {
      if (confirmAction === 'disable') {
        await disableTwoFactor.mutateAsync(body);
      } else {
        const result = await regenerateCodes.mutateAsync(body);
        setWizardCodes(result.recoveryCodes);
        setWizardOpen(true);
      }
      closeConfirmAction();
    } catch (error) {
      setModalError(
        isApiError(error)
          ? apiErrorText(error, 'auth.two_factor_invalid')
          : tCommon('errors.network'),
      );
    }
  };

  const actionPending = disableTwoFactor.isPending || regenerateCodes.isPending;

  return (
    <main className="mx-auto flex min-h-[calc(100svh-4rem)] w-full max-w-3xl flex-col gap-6 p-6 desktop-s:p-8">
      <div className="flex flex-col gap-1">
        <Typography as="h1" size="h3">
          {t('title')}
        </Typography>
        <Typography as="p" size="body-s" color="text-secondary">
          {t('subtitle')}
        </Typography>
      </div>

      {status.isPending ? (
        <div className="flex flex-col gap-3" role="status" aria-label={t('loading')}>
          <Skeleton className="h-24 w-full" />
        </div>
      ) : status.error ? (
        <Alert
          palette="danger"
          title={t('loadFailed')}
          description={tCommon('errors.connection')}
          action={{
            label: tCommon('actions.retry'),
            onClick: () => {
              void status.refetch();
            },
          }}
        />
      ) : (
        <section className="flex flex-col gap-4 rounded-xl border border-line bg-surface p-4">
          <div className="flex items-start justify-between gap-4">
            <div className="flex flex-col gap-1">
              <Typography as="h2" size="h5">
                {t('twoFactor.title')}
              </Typography>
              <Typography as="p" size="body-s" color="text-secondary">
                {status.data?.enabled
                  ? t('twoFactor.enabledBody', { count: status.data.recoveryCodesRemaining })
                  : t('twoFactor.disabledBody')}
              </Typography>
            </div>
            <Typography
              as="span"
              size="body-s"
              weight="700"
              color={status.data?.enabled ? 'success' : 'text-secondary'}
            >
              {status.data?.enabled ? t('twoFactor.enabled') : t('twoFactor.disabled')}
            </Typography>
          </div>

          {status.data?.enabled ? (
            <div className="flex flex-wrap gap-2 border-t border-line pt-4">
              <Button
                variant="secondary"
                onClick={() => {
                  setConfirmAction('regenerate');
                }}
              >
                {t('actions.regenerate')}
              </Button>
              <Button
                palette="danger"
                onClick={() => {
                  setConfirmAction('disable');
                }}
              >
                {t('actions.disable')}
              </Button>
            </div>
          ) : (
            <div className="border-t border-line pt-4">
              <Button
                fullWidth
                className="h-auto min-h-9 whitespace-normal py-1.5 desktop-s:h-9 desktop-s:w-auto desktop-s:whitespace-nowrap desktop-s:py-0"
                onClick={() => {
                  setWizardCodes(undefined);
                  setWizardOpen(true);
                }}
              >
                {t('actions.enable')}
              </Button>
            </div>
          )}
        </section>
      )}

      <PasskeysSection />

      {wizardOpen ? (
        <TwoFactorSetupWizard
          initialCodes={wizardCodes}
          onClose={() => {
            setWizardOpen(false);
            setWizardCodes(undefined);
          }}
        />
      ) : null}

      <Modal
        isShown={confirmAction !== null}
        onClose={closeConfirmAction}
        title={
          confirmAction === 'disable' ? t('confirm.disableTitle') : t('confirm.regenerateTitle')
        }
        size="s"
        secondaryAction={{ label: tCommon('actions.cancel'), onClick: closeConfirmAction }}
        primaryAction={{
          label:
            confirmAction === 'disable'
              ? t('confirm.disableSubmit')
              : t('confirm.regenerateSubmit'),
          palette: confirmAction === 'disable' ? 'danger' : 'primary',
          disabled: !password || !factorCode.trim() || actionPending,
          onClick: () => {
            void submitConfirmAction();
          },
        }}
      >
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submitConfirmAction();
          }}
        >
          <Typography as="p" size="body-s" color="text-secondary">
            {confirmAction === 'disable' ? t('confirm.disableBody') : t('confirm.regenerateBody')}
          </Typography>
          {modalError ? (
            <Alert palette="danger" title={t('actionFailed')} description={modalError} />
          ) : null}
          <Field label={t('confirm.password')}>
            <Input
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => {
                setPassword(event.target.value);
                setModalError(undefined);
              }}
            />
          </Field>
          <Field label={t('confirm.code')} hint={t('confirm.codeHint')}>
            <Input
              autoComplete="one-time-code"
              value={factorCode}
              onChange={(event) => {
                setFactorCode(event.target.value);
                setModalError(undefined);
              }}
            />
          </Field>
        </form>
      </Modal>
    </main>
  );
}
