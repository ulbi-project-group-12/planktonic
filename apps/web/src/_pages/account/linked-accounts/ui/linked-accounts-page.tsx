'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { getSessionStamp, isApiError, useApiErrorText } from '@/shared/api';
import { Alert, Button, Modal, Skeleton, Typography } from '@/shared/ui';
import {
  useCompleteGithubLink,
  useLinkedAccounts,
  useStartGithubLink,
  useUnlinkGithub,
} from '../api/linked-accounts';
import { takeLinkFragment, type LinkFragment } from '../model/link-fragment';
import { GithubMark } from './github-mark';

interface LinkConfirm {
  ticket: string;
  login: string | null;
}

/**
 * The linked external accounts (UL-160). A linking flow started here returns with the ticket in
 * the fragment, and the screen asks "link @login?" before spending it: the api confirms only a
 * ticket presented by the account it was issued to, and the person sees what they are linking.
 */
export function LinkedAccountsPage() {
  const t = useTranslations('account.linkedAccounts');
  const tCommon = useTranslations('common');
  const apiErrorText = useApiErrorText();
  const format = useFormatter();
  const accounts = useLinkedAccounts();
  const startLink = useStartGithubLink();
  const completeLink = useCompleteGithubLink();
  const unlink = useUnlinkGithub();
  const [fragment, setFragment] = useState<LinkFragment>({ kind: 'none' });
  const [confirmLink, setConfirmLink] = useState<LinkConfirm | null>(null);
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const readRef = useRef(false);

  useEffect(() => {
    // StrictMode runs this twice; the first run already removed the fragment.
    if (readRef.current) return;
    readRef.current = true;
    const taken = takeLinkFragment(window.location, window.history);
    setFragment(taken);
    if (taken.kind === 'ticket') setConfirmLink({ ticket: taken.ticket, login: taken.login });
  }, []);

  // The contract knows one provider today, so the list's first row is the GitHub row.
  const githubAccount = accounts.data?.[0];
  const busy = startLink.isPending || completeLink.isPending || unlink.isPending;

  const onStartLink = async () => {
    setActionError(undefined);
    const session = getSessionStamp();
    try {
      const { authorizeUrl } = await startLink.mutateAsync();
      if (session !== getSessionStamp()) return;
      // A full navigation: the flow continues on GitHub and returns to this very screen.
      window.location.assign(authorizeUrl);
    } catch (error) {
      setActionError(isApiError(error) ? apiErrorText(error) : tCommon('errors.network'));
    }
  };

  const onConfirmLink = async () => {
    if (!confirmLink || busy) return;
    setActionError(undefined);
    const ticket = confirmLink.ticket;
    setConfirmLink(null);
    try {
      await completeLink.mutateAsync(ticket);
    } catch (error) {
      setActionError(isApiError(error) ? apiErrorText(error) : tCommon('errors.network'));
    }
  };

  const onConfirmUnlink = async () => {
    if (busy) return;
    setActionError(undefined);
    setConfirmUnlink(false);
    try {
      await unlink.mutateAsync();
    } catch (error) {
      setActionError(isApiError(error) ? apiErrorText(error) : tCommon('errors.network'));
    }
  };

  return (
    <main className="mx-auto flex min-h-full w-full max-w-3xl flex-col gap-6 p-6 desktop-s:p-8">
      <div className="flex flex-col gap-1">
        <Typography as="h1" size="h3">
          {t('title')}
        </Typography>
        <Typography as="p" size="body-s" color="text-secondary">
          {t('subtitle')}
        </Typography>
      </div>

      {fragment.kind === 'error' ? (
        <Alert
          palette="danger"
          title={t('linkFailed')}
          description={fragmentErrorText(t, fragment.code)}
        />
      ) : null}
      {actionError ? (
        <Alert palette="danger" title={t('actionFailed')} description={actionError} />
      ) : null}

      {accounts.isPending ? (
        <div className="flex flex-col gap-3" role="status" aria-label={t('loading')}>
          <Skeleton className="h-16 w-full" />
        </div>
      ) : accounts.error ? (
        <Alert
          palette="danger"
          title={t('loadFailed')}
          description={tCommon('errors.connection')}
          action={{
            label: tCommon('actions.retry'),
            onClick: () => {
              void accounts.refetch();
            },
          }}
        />
      ) : (
        <section className="flex flex-col gap-4">
          <div className="flex items-center justify-between gap-4 rounded-xl border border-line bg-surface p-4">
            <span className="flex min-w-0 items-center gap-3">
              <GithubMark className="size-8 shrink-0 text-fg-muted" />
              <span className="flex min-w-0 flex-col">
                <Typography as="span" size="body" weight="700">
                  {t('providerName')}
                </Typography>
                {githubAccount ? (
                  <Typography as="span" size="body-s" color="text-secondary" className="truncate">
                    {t('linkedAs', { login: githubAccount.login })} ·{' '}
                    {t('linkedAt', {
                      date: format.dateTime(new Date(githubAccount.linkedAt), {
                        dateStyle: 'medium',
                      }),
                    })}
                  </Typography>
                ) : (
                  <Typography as="span" size="body-s" color="text-secondary">
                    {t('notLinked')}
                  </Typography>
                )}
              </span>
            </span>
            {githubAccount ? (
              <Button
                variant="subtle"
                palette="danger"
                size="s"
                loading={unlink.isPending}
                disabled={busy}
                aria-label={t('unlinkLabel', { login: githubAccount.login })}
                onClick={() => {
                  setConfirmUnlink(true);
                }}
              >
                {t('unlink')}
              </Button>
            ) : (
              <Button
                variant="secondary"
                size="s"
                loading={startLink.isPending}
                disabled={busy}
                onClick={() => {
                  void onStartLink();
                }}
              >
                {t('link')}
              </Button>
            )}
          </div>
        </section>
      )}

      <Modal
        isShown={confirmLink !== null}
        onClose={() => {
          setConfirmLink(null);
        }}
        title={
          confirmLink?.login
            ? t('confirmLink.title', { login: confirmLink.login })
            : t('confirmLink.titleUnknown')
        }
        size="s"
        secondaryAction={{
          label: tCommon('actions.cancel'),
          onClick: () => {
            setConfirmLink(null);
          },
        }}
        primaryAction={{
          label: t('confirmLink.submit'),
          onClick: () => {
            void onConfirmLink();
          },
        }}
      >
        {t('confirmLink.body')}
      </Modal>

      <Modal
        isShown={confirmUnlink}
        onClose={() => {
          setConfirmUnlink(false);
        }}
        title={t('confirmUnlink.title')}
        size="s"
        secondaryAction={{
          label: tCommon('actions.cancel'),
          onClick: () => {
            setConfirmUnlink(false);
          },
        }}
        primaryAction={{
          label: t('confirmUnlink.submit'),
          palette: 'danger',
          onClick: () => {
            void onConfirmUnlink();
          },
        }}
      >
        {t('confirmUnlink.body')}
      </Modal>
    </main>
  );
}

/** The text of an error the linking redirect carried in the fragment, by its code. */
function fragmentErrorText(
  t: ReturnType<typeof useTranslations<'account.linkedAccounts'>>,
  code: string,
): string {
  type Key = Parameters<typeof t>[0];
  const keys: Record<string, Key> = {
    'auth.github_unavailable': 'errors.unavailable',
    'auth.github_state_invalid': 'errors.stateInvalid',
    'auth.github_upstream': 'errors.upstream',
    'auth.github_no_verified_email': 'errors.noVerifiedEmail',
    'auth.github_no_deliverable_email': 'errors.noDeliverableEmail',
    'auth.github_cancelled': 'errors.cancelled',
    'auth.github_email_unverified': 'errors.emailUnverified',
    'auth.github_unlinked': 'errors.unlinked',
    'auth.github_account_taken': 'errors.accountTaken',
    'auth.too_many_github_requests': 'errors.tooMany',
    'auth.unauthorized': 'errors.deactivated',
  };
  const key = keys[code];
  if (key && t.has(key)) return t(key);
  return t('errors.upstream');
}
