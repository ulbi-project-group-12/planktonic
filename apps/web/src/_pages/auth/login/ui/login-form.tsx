'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type SyntheticEvent } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { zodResolver } from '@hookform/resolvers/zod';
import { useForm, type FieldError } from 'react-hook-form';
import { Eye, EyeOff } from 'lucide-react';
import {
  LoginRateLimitResponseSchema,
  LoginRequestSchema,
  type LoginRequest,
} from '@app/contracts';
import {
  getApiIssues,
  getWorkspaceListQueryOptions,
  hasApiStatus,
  isApiError,
  useApiErrorText,
} from '@/shared/api';
import { consumeVerificationContinuation, routes } from '@/shared/config';
import { Alert, Button, Field, Input, Link } from '@/shared/ui';
import { useCompleteTwoFactorSignIn, useSignIn } from '../api/sign-in';
import { validationMessage, type LoginField } from '../model/messages';

const MIN_NOTICE_MS = 20_000;

const FIELDS: readonly LoginField[] = ['email', 'password'];

export function LoginForm({ next }: { next?: string } = {}) {
  const t = useTranslations('auth');
  const tCommon = useTranslations('common');
  const router = useRouter();
  const queryClient = useQueryClient();
  const signIn = useSignIn();
  const completeTwoFactor = useCompleteTwoFactorSignIn();
  const [submitError, setSubmitError] = useState<string>();
  const [twoFactorTicket, setTwoFactorTicket] = useState<string>();
  const [twoFactorCode, setTwoFactorCode] = useState('');
  // The whole second step, sign-in navigation included: "Back to password" waits for it.
  const [twoFactorBusy, setTwoFactorBusy] = useState(false);
  const [retryNotice, setRetryNotice] = useState<{ seconds: number }>();
  const [isRateLimited, setIsRateLimited] = useState(false);
  useEffect(() => {
    if (!retryNotice) return;
    const waitMs = retryNotice.seconds * 1000;
    const unlock = window.setTimeout(() => {
      setIsRateLimited(false);
    }, waitMs);
    const dismiss = window.setTimeout(
      () => {
        setRetryNotice(undefined);
      },
      Math.max(MIN_NOTICE_MS, waitMs),
    );
    return () => {
      window.clearTimeout(unlock);
      window.clearTimeout(dismiss);
    };
  }, [retryNotice]);
  const [passwordVisible, setPasswordVisible] = useState(false);
  const {
    register,
    handleSubmit,
    setError,
    formState: { errors, isSubmitting },
  } = useForm<LoginRequest>({
    resolver: zodResolver(LoginRequestSchema),
    defaultValues: { email: '', password: '' },
  });

  // Counts edits of the credentials and of the second-factor code (and leaving that step): the
  // fields stay editable during the request, and "invalid email or password" / "invalid code" is
  // about the values that were sent, not about ones typed since.
  const editsRef = useRef(0);
  const apiErrorText = useApiErrorText();

  const finishSignIn = async () => {
    // Answers cached for whoever used this tab before belong to another account: without
    // this, a workspace list younger than the client's staleTime would be shown as ours.
    queryClient.removeQueries();
    const destination = routes.afterLogin(next);
    if (destination !== routes.workspaces()) {
      consumeVerificationContinuation(destination);
      router.push(destination);
      return;
    }
    const workspaces = await queryClient
      .query(getWorkspaceListQueryOptions())
      .catch(() => undefined);
    const fallback = workspaces?.length === 0 ? routes.workspaceCreate() : destination;
    consumeVerificationContinuation(fallback);
    router.push(fallback);
  };

  const onSubmit = handleSubmit(
    async (values) => {
      if (isRateLimited) return;
      setRetryNotice(undefined);
      setSubmitError(undefined);
      const editsAtSubmit = editsRef.current;
      try {
        const result = await signIn.mutateAsync(values);
        if (result.kind === 'two_factor_required') {
          setTwoFactorTicket(result.ticket);
          setTwoFactorCode('');
          return;
        }
        await finishSignIn();
      } catch (error) {
        if (hasApiStatus(error, 401)) {
          if (editsRef.current === editsAtSubmit)
            setSubmitError(apiErrorText(error, 'auth.invalid_credentials'));
          return;
        }
        if (isApiError(error) && error.status === 429) {
          const limit = LoginRateLimitResponseSchema.safeParse(error.body);
          setIsRateLimited(true);
          setRetryNotice({
            seconds: limit.success ? Math.min(60, limit.data.retryAfterSeconds) : 60,
          });
          return;
        }
        if (isApiError(error)) {
          let recognised = false;
          for (const issue of getApiIssues(error)) {
            const field = FIELDS.find((name) => name === issue.path);
            if (!field) continue;
            setError(
              field,
              { type: 'server', message: apiErrorText(issue) },
              { shouldFocus: !recognised },
            );
            recognised = true;
          }
          if (!recognised) setSubmitError(apiErrorText({ code: 'server.internal' }));
          return;
        }
        setSubmitError(tCommon('errors.network'));
      }
    },
    () => {
      setSubmitError(undefined);
    },
  );

  const onTwoFactorSubmit = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!twoFactorTicket || twoFactorBusy || isRateLimited || !twoFactorCode.trim()) return;
    setRetryNotice(undefined);
    setSubmitError(undefined);
    setTwoFactorBusy(true);
    const editsAtSubmit = editsRef.current;
    try {
      await completeTwoFactor.mutateAsync({ ticket: twoFactorTicket, code: twoFactorCode.trim() });
      await finishSignIn();
    } catch (error) {
      if (hasApiStatus(error, 401)) {
        if (editsRef.current === editsAtSubmit)
          setSubmitError(apiErrorText(error, 'auth.two_factor_invalid'));
        return;
      }
      if (isApiError(error) && error.status === 429) {
        const limit = LoginRateLimitResponseSchema.safeParse(error.body);
        setIsRateLimited(true);
        setRetryNotice({
          seconds: limit.success ? Math.min(60, limit.data.retryAfterSeconds) : 60,
        });
        return;
      }
      setSubmitError(isApiError(error) ? apiErrorText(error) : tCommon('errors.network'));
    } finally {
      setTwoFactorBusy(false);
    }
  };

  // The banner describes the values that were sent: once they change, it is out of date.
  const clearSubmitError = () => {
    editsRef.current += 1;
    setSubmitError(undefined);
  };

  const errorText = (field: LoginField, error: FieldError | undefined) => {
    if (!error) return undefined;
    return error.type === 'server' ? error.message : validationMessage(t, field, error.type);
  };

  return (
    // method="post": a submit before hydration (or with scripts off) is a native one, and the
    // default GET would put the email and the password into the address bar and server logs.
    <form
      method="post"
      onSubmit={twoFactorTicket ? onTwoFactorSubmit : onSubmit}
      noValidate
      className="flex w-full flex-col gap-5"
    >
      {retryNotice ? (
        <Alert
          palette="warning"
          title={isRateLimited ? t('login.form.rateLimited') : t('login.form.canRetry')}
          description={
            isRateLimited ? t('login.form.retryIn', { seconds: retryNotice.seconds }) : undefined
          }
        />
      ) : submitError ? (
        <Alert palette="danger" title={t('login.form.failed')} description={submitError} />
      ) : null}
      {twoFactorTicket ? (
        <>
          <Field
            label={<span className="text-fg-secondary">{t('login.twoFactor.code')}</span>}
            hint={t('login.twoFactor.hint')}
          >
            <Input
              key="two-factor-code"
              type="text"
              autoComplete="one-time-code"
              placeholder={t('login.twoFactor.placeholder')}
              aria-required
              autoFocus
              className="px-3.5"
              value={twoFactorCode}
              onChange={(event) => {
                setTwoFactorCode(event.target.value);
                clearSubmitError();
              }}
            />
          </Field>
          <Button
            type="submit"
            size="l"
            loading={twoFactorBusy}
            disabled={isRateLimited || !twoFactorCode.trim()}
            fullWidth
            className="text-[15px] leading-6"
          >
            {t('login.twoFactor.submit')}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="m"
            fullWidth
            disabled={twoFactorBusy}
            onClick={() => {
              setTwoFactorTicket(undefined);
              setTwoFactorCode('');
              clearSubmitError();
            }}
          >
            {t('login.twoFactor.back')}
          </Button>
        </>
      ) : (
        <>
          <Field
            label={<span className="text-fg-secondary">{t('fields.email')}</span>}
            error={errorText('email', errors.email)}
          >
            <Input
              type="email"
              autoComplete="email"
              placeholder={t('fields.emailPlaceholder')}
              aria-required
              autoFocus
              className="px-3.5"
              {...register('email', { onChange: clearSubmitError })}
            />
          </Field>
          <div className="relative">
            <Field
              label={<span className="text-fg-secondary">{t('fields.password')}</span>}
              error={errorText('password', errors.password)}
            >
              <Input
                type={passwordVisible ? 'text' : 'password'}
                autoComplete="current-password"
                placeholder="••••••••"
                aria-required
                className="pl-3.5 pr-1.5"
                action={
                  <button
                    type="button"
                    aria-label={
                      passwordVisible
                        ? t('passwordToggle.hidePassword')
                        : t('passwordToggle.showPassword')
                    }
                    aria-pressed={passwordVisible}
                    className="flex size-8 cursor-pointer items-center justify-center rounded-lg text-fg-muted transition-colors hover:bg-sunken hover:text-fg-primary focus-visible:ring-2 focus-visible:ring-brand-ring focus-visible:outline-none"
                    onMouseDown={(event) => {
                      event.preventDefault();
                    }}
                    onClick={(event) => {
                      event.stopPropagation();
                      setPasswordVisible((visible) => !visible);
                    }}
                  >
                    {passwordVisible ? (
                      <EyeOff className="size-5" aria-hidden />
                    ) : (
                      <Eye className="size-5" aria-hidden />
                    )}
                  </button>
                }
                {...register('password', { onChange: clearSubmitError })}
              />
            </Field>
            <Link
              href={routes.forgotPassword()}
              className="absolute top-0 right-0 font-bold leading-6"
            >
              {t('login.form.forgotPassword')}
            </Link>
          </div>
          <Button
            type="submit"
            size="l"
            loading={isSubmitting}
            disabled={isRateLimited}
            fullWidth
            className="text-[15px] leading-6"
          >
            {t('login.form.submit')}
          </Button>
        </>
      )}
    </form>
  );
}
