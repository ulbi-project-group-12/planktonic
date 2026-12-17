'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CircleCheck,
  Copy,
  Download,
  KeyRound,
  QrCode,
  RectangleEllipsis,
  ShieldCheck,
  Smartphone,
  type LucideIcon,
} from 'lucide-react';
import { toCanvas } from 'qrcode';
import { getApiErrorCode, isApiError, useApiErrorText } from '@/shared/api';
import { cn } from '@/shared/lib';
import { Alert, Button, Field, Input, Modal, Typography } from '@/shared/ui';
import { useConfirmTwoFactorSetup, useStartTwoFactorSetup } from '../api/two-factor';
import { ReauthModal } from './reauth-modal';

interface PendingSetup {
  secret: string;
  otpauthUrl: string;
}
type SetupStep = 'intro' | 'connect' | 'verify' | 'recovery';
/** The request an `auth.reauth_required` answer refused, repeated once the session re-authenticates. */
type ReauthRetry = 'start' | 'confirm';

function needsReauth(cause: unknown): boolean {
  return isApiError(cause) && getApiErrorCode(cause)?.code === 'auth.reauth_required';
}

const stepOrder: readonly SetupStep[] = ['intro', 'connect', 'verify', 'recovery'];
const stepIcons: Record<SetupStep, LucideIcon> = {
  intro: ShieldCheck,
  connect: QrCode,
  verify: RectangleEllipsis,
  recovery: KeyRound,
};
const actionRowClasses =
  'max-desktop-s:sticky max-desktop-s:bottom-0 max-desktop-s:z-10 max-desktop-s:-mx-4 max-desktop-s:border-t max-desktop-s:border-line max-desktop-s:bg-surface max-desktop-s:px-4 max-desktop-s:py-3';

function SetupQr({ value, alt }: { value: string; alt: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    // Canvas, not an <img> with a data URL: the QR itself is the encoded TOTP secret, so the
    // browser must not treat it as an image/link to open, upload to visual search or drag away.
    void toCanvas(canvas, value, { margin: 1, width: 224 }).catch(() => undefined);
  }, [value]);
  return (
    <canvas
      ref={canvasRef}
      role="img"
      aria-label={alt}
      width={224}
      height={224}
      draggable={false}
      className="block size-56 self-center select-none rounded-xl border border-line bg-white"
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
  const [openAppHint, setOpenAppHint] = useState(false);
  const [closeWarning, setCloseWarning] = useState(false);
  const [reauthRetry, setReauthRetry] = useState<ReauthRetry>();

  const finish = () => {
    onDone?.();
    onClose();
  };
  const requestClose = () => {
    // The server may already have enabled 2FA: closing now would drop the recovery codes that
    // only the pending answer carries.
    if (confirmSetup.isPending) return;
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
      const started = await startSetup.mutateAsync();
      // A restart seals a new secret: "Copied" must not vouch for the previous key.
      setCopiedKey(false);
      setSetup(started);
      setStep('connect');
    } catch (cause) {
      // UL-484: the secret is issued only to a session that confirmed its owner just now.
      if (needsReauth(cause)) {
        setReauthRetry('start');
        return;
      }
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
      setSetup(undefined);
      setStep('recovery');
    } catch (cause) {
      // The 10-minute window does not slide: a slow setup confirms the owner again, keeping the code.
      if (needsReauth(cause)) {
        setReauthRetry('confirm');
        return;
      }
      setError(apiText(cause, 'auth.two_factor_invalid'));
    }
  };
  const copySecret = async () => {
    if (!setup) return;
    const copied = await copyText(setup.secret);
    setCopiedKey(copied);
    if (!copied) setManual(true);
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
  const stepIndex = stepOrder.indexOf(step);
  return (
    <Modal
      isShown
      onClose={requestClose}
      title={title}
      titleAlign="center"
      size="l"
      className="max-desktop-s:h-dvh max-desktop-s:max-h-dvh max-desktop-s:rounded-none"
    >
      {/* A nested dialog: radix portals it and stacks it over the wizard. */}
      <ReauthModal
        isShown={reauthRetry !== undefined}
        onClose={() => {
          setReauthRetry(undefined);
        }}
        onConfirmed={() => {
          const retry = reauthRetry;
          setReauthRetry(undefined);
          void (retry === 'confirm' ? confirmConnection() : beginConnection());
        }}
      />
      <div className="mb-5 flex flex-col gap-3">
        <ol className="grid grid-cols-4">
          {stepOrder.map((item, index) => {
            const StepIcon = stepIcons[item];
            const complete = index < stepIndex;
            const current = index === stepIndex;
            return (
              <li
                key={item}
                aria-current={current ? 'step' : undefined}
                className="relative flex min-w-0 flex-col items-center gap-1.5 px-1 text-center"
              >
                {index > 0 ? (
                  <span
                    aria-hidden
                    className={cn(
                      'absolute top-4 right-1/2 h-0.5 w-1/2 -translate-y-1/2 transition-colors',
                      index <= stepIndex ? 'bg-brand-primary' : 'bg-line',
                    )}
                  />
                ) : null}
                {index < stepOrder.length - 1 ? (
                  <span
                    aria-hidden
                    className={cn(
                      'absolute top-4 left-1/2 h-0.5 w-1/2 -translate-y-1/2 transition-colors',
                      index < stepIndex ? 'bg-brand-primary' : 'bg-line',
                    )}
                  />
                ) : null}
                <span
                  className={cn(
                    'z-10 flex size-8 shrink-0 items-center justify-center rounded-full border transition-colors',
                    complete && 'border-transparent bg-brand-primary text-on-brand',
                    current && 'border-brand-primary bg-brand-subtle text-brand-text',
                    !complete && !current && 'border-line bg-sunken text-fg-muted',
                  )}
                >
                  {complete ? (
                    <Check className="size-4" aria-hidden />
                  ) : (
                    <StepIcon className="size-4" aria-hidden />
                  )}
                </span>
                <span
                  className={cn(
                    'text-caption leading-tight text-fg-muted transition-colors desktop-s:text-body-xs',
                    complete && 'text-fg-secondary',
                    current && 'font-bold text-brand-text',
                  )}
                >
                  {t(`wizard.steps.${item}`)}
                </span>
              </li>
            );
          })}
        </ol>
        <div className="flex justify-center">
          <Typography
            as="p"
            size="caption"
            weight="700"
            className="rounded-full bg-brand-subtle px-3 py-1 text-brand-text"
          >
            {t('wizard.progress', { step: stepIndex + 1 })}
          </Typography>
        </div>
      </div>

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
            <div className="flex items-center gap-3">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-brand-subtle text-brand-text">
                <Smartphone className="size-5" aria-hidden />
              </span>
              <Typography as="h3" size="body-s" weight="700">
                {t('wizard.appsTitle')}
              </Typography>
            </div>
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
          <div className={cn('flex justify-center gap-2 desktop-s:justify-end', actionRowClasses)}>
            <Button variant="secondary" onClick={onClose}>
              {tCommon('actions.cancel')}
            </Button>
            <Button onClick={() => void beginConnection()} loading={startSetup.isPending}>
              {t('wizard.haveApp')}
              <ArrowRight aria-hidden />
            </Button>
          </div>
        </div>
      ) : null}

      {step === 'connect' && setup ? (
        <div className="flex flex-col gap-5">
          <Typography as="p" size="body-s" color="text-secondary" className="text-center">
            {t('wizard.connectBody')}
          </Typography>
          <div className="flex flex-col items-center gap-3 text-center max-desktop-s:hidden">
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
              {copiedKey ? <CircleCheck aria-hidden /> : <Copy aria-hidden />}
              {copiedKey ? t('wizard.copied') : t('wizard.copyKey')}
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                setOpenAppHint(true);
                window.location.href = setup.otpauthUrl;
              }}
            >
              <Smartphone aria-hidden />
              {t('wizard.openApp')}
            </Button>
            {openAppHint ? (
              <Typography as="p" size="body-xs" color="text-muted">
                {t('wizard.openAppHint')}
              </Typography>
            ) : null}
            <Button
              variant="subtle"
              onClick={() => {
                setMobileQr((value) => !value);
              }}
            >
              <QrCode aria-hidden />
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
              <KeyRound aria-hidden />
              {manual ? t('wizard.hideManual') : t('wizard.showManual')}
            </Button>
            {manual ? (
              <div className="flex flex-col gap-2">
                <code className="break-all rounded-lg bg-sunken px-3 py-2 text-body-s text-fg-primary">
                  {setup.secret}
                </code>
                <Button variant="secondary" onClick={() => void copySecret()}>
                  {copiedKey ? <CircleCheck aria-hidden /> : <Copy aria-hidden />}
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
          <div className={cn('flex justify-between gap-2', actionRowClasses)}>
            <Button
              variant="secondary"
              onClick={() => {
                setStep('intro');
              }}
            >
              <ArrowLeft aria-hidden />
              {t('wizard.back')}
            </Button>
            <Button
              onClick={() => {
                setStep('verify');
              }}
            >
              {t('wizard.continue')}
              <ArrowRight aria-hidden />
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
                setCode(event.target.value.replace(/\D/g, '').slice(0, 6));
                setError(undefined);
              }}
            />
          </Field>
          <div className={cn('flex justify-between gap-2', actionRowClasses)}>
            <Button
              type="button"
              variant="secondary"
              disabled={confirmSetup.isPending}
              onClick={() => {
                setStep('connect');
              }}
            >
              <ArrowLeft aria-hidden />
              {t('wizard.back')}
            </Button>
            <Button
              type="submit"
              loading={confirmSetup.isPending}
              disabled={!/^\d{6}$/.test(code.trim())}
            >
              <ShieldCheck aria-hidden />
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
              {copiedCodes ? <CircleCheck aria-hidden /> : <Copy aria-hidden />}
              {copiedCodes ? t('recovery.copied') : t('recovery.copy')}
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                downloadText('recovery-codes.txt', codes.join('\n'));
              }}
            >
              <Download aria-hidden />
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
          <div className={cn('flex justify-center gap-2 desktop-s:justify-end', actionRowClasses)}>
            {closeWarning ? (
              <Button variant="secondary" onClick={onClose}>
                {t('wizard.closeWithoutSaving')}
              </Button>
            ) : null}
            <Button onClick={finish}>
              <Check aria-hidden />
              {t('recovery.saved')}
            </Button>
          </div>
        </div>
      ) : null}
    </Modal>
  );
}
