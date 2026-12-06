'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toCanvas } from 'qrcode';
import { isApiError, useApiErrorText } from '@/shared/api';
import { Alert, Button, Field, Input, Modal, Typography } from '@/shared/ui';
import { useConfirmTwoFactorSetup, useStartTwoFactorSetup } from '../api/two-factor';

interface PendingSetup {
  secret: string;
  otpauthUrl: string;
}
type SetupStep = 'intro' | 'connect' | 'verify' | 'recovery';

function SetupQr({ value, alt }: { value: string; alt: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    // Canvas, not an <img> with a data URL: the QR itself is the encoded TOTP secret, so the
    // browser must not treat it as an image/link to open, upload to visual search or drag away.
    void toCanvas(canvas, value, { margin: 1, width: 192 }).catch(() => undefined);
  }, [value]);
  return (
    <canvas
      ref={canvasRef}
      role="img"
      aria-label={alt}
      width={192}
      height={192}
      draggable={false}
      className="block size-48 select-none rounded-xl border border-line bg-white"
    />
  );
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function downloadText(fileName: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.click();
  URL.revokeObjectURL(url);
}

/** Guided responsive TOTP setup: desktop scans the QR, mobile copies the key or opens the app. */
export function TwoFactorSetupWizard({
  initialCodes,
  onDone,
  onClose,
}: {
  /** Regenerated codes of an already enabled account: the wizard opens directly on recovery. */
  initialCodes?: string[];
  onDone?: () => void;
  onClose: () => void;
}) {
  const t = useTranslations('account.security');
  const tCommon = useTranslations('common');
  const apiErrorText = useApiErrorText();
  const startSetup = useStartTwoFactorSetup();
  const confirmSetup = useConfirmTwoFactorSetup();
  const [step, setStep] = useState<SetupStep>(initialCodes ? 'recovery' : 'intro');
  const [setup, setSetup] = useState<PendingSetup>();
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[] | undefined>(initialCodes);
  const [error, setError] = useState<string>();
  const [manual, setManual] = useState(false);
  const [mobileQr, setMobileQr] = useState(false);
  const [copiedKey, setCopiedKey] = useState(false);
  const [copiedCodes, setCopiedCodes] = useState(false);
  const [closeWarning, setCloseWarning] = useState(false);

  const finish = () => {
    onDone?.();
    onClose();
  };
  const requestClose = () => {
    if (step === 'recovery' && !closeWarning) {
      setCloseWarning(true);
      return;
    }
    onClose();
  };
  const apiText = (cause: unknown, fallback: string) =>
    isApiError(cause) ? apiErrorText(cause, fallback) : tCommon('errors.network');

  const beginConnection = async () => {
    setError(undefined);
    try {
      setSetup(await startSetup.mutateAsync());
      setStep('connect');
    } catch (cause) {
      setError(apiText(cause, 'auth.two_factor_already_enabled'));
    }
  };
  const confirmConnection = async () => {
    if (!/^\d{6}$/.test(code.trim())) return;
    setError(undefined);
    try {
      const result = await confirmSetup.mutateAsync(code.trim());
      setCodes(result.recoveryCodes);
      setCode('');
      setStep('recovery');
    } catch (cause) {
      setError(apiText(cause, 'auth.two_factor_invalid'));
    }
  };
  const copySecret = async () => {
    if (setup) setCopiedKey(await copyText(setup.secret));
  };
  const copyCodes = async () => {
    if (codes) setCopiedCodes(await copyText(codes.join('\n')));
  };

  const title =
    step === 'intro'
      ? t('wizard.introTitle')
      : step === 'connect'
        ? t('wizard.connectTitle')
        : step === 'verify'
          ? t('wizard.verifyTitle')
          : t('wizard.recoveryTitle');
  return (
    <Modal
      isShown
      onClose={requestClose}
      title={title}
      size="l"
      className="max-desktop-s:h-dvh max-desktop-s:max-h-dvh max-desktop-s:rounded-none"
    >
      <Typography as="p" size="body-xs" color="text-muted">
        {t('wizard.progress', {
          step: step === 'intro' ? 1 : step === 'connect' ? 2 : step === 'verify' ? 3 : 4,
        })}
      </Typography>

      {error ? (
        <div className="mb-4">
          <Alert palette="danger" title={t('actionFailed')} description={error} />
        </div>
      ) : null}

      {step === 'intro' ? (
        <div className="flex flex-col gap-5">
          <Typography as="p" size="body-s" color="text-secondary">
            {t('wizard.introBody')}
          </Typography>
          <div className="flex flex-col gap-3 rounded-xl border border-line bg-sunken p-4">
            <Typography as="h3" size="body-s" weight="700">
              {t('wizard.appsTitle')}
            </Typography>
            <ul className="list-disc pl-5 text-body-s text-fg-secondary">
              <li>{t('wizard.appPasswords')}</li>
              <li>{t('wizard.appGoogle')}</li>
              <li>{t('wizard.appMicrosoft')}</li>
              <li>{t('wizard.appManagers')}</li>
            </ul>
            <Typography as="p" size="body-xs" color="text-muted">
              {t('wizard.appsHint')}
            </Typography>
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={onClose}>
              {tCommon('actions.cancel')}
            </Button>
            <Button onClick={() => void beginConnection()} loading={startSetup.isPending}>
              {t('wizard.haveApp')}
            </Button>
          </div>
        </div>
      ) : null}

      {step === 'connect' && setup ? (
        <div className="flex flex-col gap-5">
          <Typography as="p" size="body-s" color="text-secondary">
            {t('wizard.connectBody')}
          </Typography>
          <div className="flex flex-col items-start gap-3 max-desktop-s:hidden">
            <SetupQr value={setup.otpauthUrl} alt={t('setup.qrAlt')} />
            <Typography as="p" size="body-xs" color="text-muted">
              {t('wizard.scanHint')}
            </Typography>
          </div>
          <div className="flex flex-col gap-3 rounded-xl border border-line bg-sunken p-4 desktop-s:hidden">
            <Typography as="p" size="body-s" color="text-secondary">
              {t('wizard.mobileBody')}
            </Typography>
            <Button onClick={() => void copySecret()}>
              {copiedKey ? t('wizard.copied') : t('wizard.copyKey')}
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                window.location.href = setup.otpauthUrl;
              }}
            >
              {t('wizard.openApp')}
            </Button>
            <Button
              variant="subtle"
              onClick={() => {
                setMobileQr((value) => !value);
              }}
            >
              {mobileQr ? t('wizard.hideQr') : t('wizard.showQr')}
            </Button>
            {mobileQr ? <SetupQr value={setup.otpauthUrl} alt={t('setup.qrAlt')} /> : null}
          </div>
          <div className="flex flex-col gap-2">
            <Button
              variant="subtle"
              onClick={() => {
                setManual((value) => !value);
              }}
            >
              {manual ? t('wizard.hideManual') : t('wizard.showManual')}
            </Button>
            {manual ? (
              <div className="flex flex-col gap-2">
                <code className="break-all rounded-lg bg-sunken px-3 py-2 text-body-s text-fg-primary">
                  {setup.secret}
                </code>
                <Button variant="secondary" onClick={() => void copySecret()}>
                  {copiedKey ? t('wizard.copied') : t('wizard.copyKey')}
                </Button>
              </div>
            ) : null}
          </div>
          <Alert
            palette="warning"
            title={t('wizard.secretWarningTitle')}
            description={t('setup.secretWarning')}
          />
          <div className="flex justify-between gap-2">
            <Button
              variant="secondary"
              onClick={() => {
                setStep('intro');
              }}
            >
              {t('wizard.back')}
            </Button>
            <Button
              onClick={() => {
                setStep('verify');
              }}
            >
              {t('wizard.continue')}
            </Button>
          </div>
        </div>
      ) : null}

      {step === 'verify' ? (
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void confirmConnection();
          }}
        >
          <Typography as="p" size="body-s" color="text-secondary">
            {t('wizard.verifyBody')}
          </Typography>
          <Field label={t('setup.code')} hint={t('wizard.verifyHint')}>
            <Input
              value={code}
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="123456"
              autoFocus
              onChange={(event) => {
                setCode(event.target.value);
                setError(undefined);
              }}
            />
          </Field>
          <div className="flex justify-between gap-2">
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                setStep('connect');
              }}
            >
              {t('wizard.back')}
            </Button>
            <Button
              type="submit"
              loading={confirmSetup.isPending}
              disabled={!/^\d{6}$/.test(code.trim())}
            >
              {t('setup.submit')}
            </Button>
          </div>
        </form>
      ) : null}

      {step === 'recovery' && codes ? (
        <div className="flex flex-col gap-4">
          <Typography as="p" size="body-s" color="text-secondary">
            {t('wizard.recoveryBody')}
          </Typography>
          <ol className="grid grid-cols-1 gap-2 font-mono text-body-s desktop-s:grid-cols-2">
            {codes.map((recoveryCode) => (
              <li
                key={recoveryCode}
                className="rounded-lg bg-sunken px-3 py-2 text-center text-fg-primary"
              >
                {recoveryCode}
              </li>
            ))}
          </ol>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={() => void copyCodes()}>
              {copiedCodes ? t('recovery.copied') : t('recovery.copy')}
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                downloadText('recovery-codes.txt', codes.join('\n'));
              }}
            >
              {t('recovery.download')}
            </Button>
          </div>
          {closeWarning ? (
            <Alert
              palette="warning"
              title={t('wizard.closeWarningTitle')}
              description={t('wizard.closeWarningBody')}
            />
          ) : null}
          <div className="flex justify-end gap-2">
            {closeWarning ? (
              <Button variant="secondary" onClick={onClose}>
                {t('wizard.closeWithoutSaving')}
              </Button>
            ) : null}
            <Button onClick={finish}>{t('recovery.saved')}</Button>
          </div>
        </div>
      ) : null}
    </Modal>
  );
}
