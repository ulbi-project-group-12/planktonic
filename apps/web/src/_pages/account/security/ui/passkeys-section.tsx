'use client';

import { useState, useSyncExternalStore } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { KeyRound } from 'lucide-react';
import { PASSKEY_LIMIT, type PasskeyReauthentication } from '@app/contracts';
import {
  browserSupportsWebAuthn,
  type PublicKeyCredentialCreationOptionsJSON,
  WebAuthnAbortService,
} from '@simplewebauthn/browser';
import { isApiError, useApiErrorText, type Passkey } from '@/shared/api';
import { Alert, Button, Field, Input, Modal, Skeleton, Typography } from '@/shared/ui';
import { isPasskeyCancel } from '@/features/passkey-sign-in';
import {
  PasskeyCeremonyError,
  useAddPasskey,
  usePasskeys,
  useRemovePasskey,
} from '../api/passkeys';

const subscribeNever = () => () => undefined;

type Pending = { kind: 'add' } | { kind: 'remove'; passkey: Passkey };

/**
 * Passkeys (UL-531): the account's keys, adding one and removing one. Both ask for the same proof
 * as turning 2FA off: the password if the account has one, the authenticator or a recovery code if
 * 2FA is on, or for an account with neither a recent sign-in, which the api checks by itself.
 */
export function PasskeysSection() {
  const t = useTranslations('account.security.passkeys');
  const tCommon = useTranslations('common');
  const format = useFormatter();
  const apiErrorText = useApiErrorText();
  const passkeys = usePasskeys();
  const addPasskey = useAddPasskey();
  const removePasskey = useRemovePasskey();
  const supported = useSyncExternalStore(subscribeNever, browserSupportsWebAuthn, () => false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [modalError, setModalError] = useState<string>();
  // A closed browser prompt: said quietly, not as an error.
  const [modalNotice, setModalNotice] = useState<string>();
  const [notice, setNotice] = useState<string>();
  // Options bought by a re-authentication whose prompt was closed: a retry needs no new code.
  const [prepared, setPrepared] = useState<PublicKeyCredentialCreationOptionsJSON>();

  const needs = passkeys.data?.reauthentication;
  const askProof = !(pending?.kind === 'add' && prepared);
  const proofReady =
    !askProof || ((!needs?.password || password !== '') && (!needs?.code || code.trim() !== ''));
  const busy = addPasskey.isPending || removePasskey.isPending;

  const open = (next: Pending) => {
    setNotice(undefined);
    setModalError(undefined);
    setModalNotice(undefined);
    setPending(next);
  };

  const close = () => {
    // A prompt still open belongs to this dialog.
    if (addPasskey.isPending) WebAuthnAbortService.cancelCeremony();
    setPending(null);
    setPassword('');
    setCode('');
    setPrepared(undefined);
    setModalError(undefined);
    setModalNotice(undefined);
  };

  const submit = async () => {
    if (!pending || !proofReady || busy) return;
    setModalError(undefined);
    setModalNotice(undefined);
    const proof: PasskeyReauthentication = {
      ...(needs?.password ? { password } : {}),
      ...(needs?.code ? { code: code.trim() } : {}),
    };
    try {
      if (pending.kind === 'add') {
        const created = await addPasskey.mutateAsync({ proof, prepared });
        setNotice(t('added', { name: created.name }));
      } else {
        await removePasskey.mutateAsync({ id: pending.passkey.id, proof });
        setNotice(t('removed', { name: pending.passkey.name }));
      }
      close();
    } catch (error) {
      if (error instanceof PasskeyCeremonyError) {
        // The dialog stays for another try, with the same options: the code is already spent.
        setPrepared(error.options);
        if (isPasskeyCancel(error.cause)) setModalNotice(t('cancelled'));
        else setModalError(t('ceremonyFailed'));
        return;
      }
      setPrepared(undefined);
      setModalError(
        isApiError(error) ? apiErrorText(error, 'server.internal') : tCommon('errors.network'),
      );
    }
  };

  const list = passkeys.data?.passkeys ?? [];
  const atLimit = list.length >= PASSKEY_LIMIT;

  return (
    <section
      aria-labelledby="passkeys-title"
      className="flex flex-col gap-4 rounded-xl border border-line bg-surface p-4"
    >
      <div className="flex flex-col gap-1">
        <Typography as="h2" size="h5" id="passkeys-title">
          {t('title')}
        </Typography>
        <Typography as="p" size="body-s" color="text-secondary">
          {t('body')}
        </Typography>
      </div>

      {notice ? (
        <Alert
          palette="success"
          title={notice}
          role="status"
          closable
          onClose={() => {
            setNotice(undefined);
          }}
        />
      ) : null}

      {passkeys.isPending ? (
        <Skeleton className="h-16 w-full" />
      ) : passkeys.error ? (
        <Alert
          palette="danger"
          title={t('loadFailed')}
          description={tCommon('errors.connection')}
          action={{
            label: tCommon('actions.retry'),
            onClick: () => {
              void passkeys.refetch();
            },
          }}
        />
      ) : (
        <>
          {list.length === 0 ? (
            <Typography as="p" size="body-s" color="text-secondary">
              {t('empty')}
            </Typography>
          ) : (
            <ul className="flex flex-col divide-y divide-line border-y border-line">
              {list.map((passkey) => (
                <li key={passkey.id} className="flex items-center justify-between gap-3 py-3">
                  <div className="flex min-w-0 items-start gap-3">
                    <KeyRound className="mt-0.5 size-5 shrink-0 text-fg-muted" aria-hidden />
                    <div className="flex min-w-0 flex-col">
                      <Typography as="span" size="body" weight="700" className="truncate">
                        {passkey.name}
                      </Typography>
                      <Typography as="span" size="body-s" color="text-secondary">
                        {t('created', {
                          date: format.dateTime(new Date(passkey.createdAt), {
                            dateStyle: 'medium',
                          }),
                        })}
                        {' · '}
                        {passkey.lastUsedAt
                          ? t('lastUsed', {
                              date: format.dateTime(new Date(passkey.lastUsedAt), {
                                dateStyle: 'medium',
                              }),
                            })
                          : t('neverUsed')}
                        {passkey.backedUp ? ` · ${t('synced')}` : ''}
                      </Typography>
                    </div>
                  </div>
                  <Button
                    variant="secondary"
                    palette="danger"
                    aria-label={t('removeLabel', { name: passkey.name })}
                    onClick={() => {
                      open({ kind: 'remove', passkey });
                    }}
                  >
                    {t('remove')}
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {supported ? (
            <div className="flex flex-col gap-2">
              <Button
                className="self-start"
                disabled={atLimit}
                onClick={() => {
                  open({ kind: 'add' });
                }}
              >
                {t('add')}
              </Button>
              {atLimit ? (
                <Typography as="p" size="body-s" color="text-secondary">
                  {t('limit')}
                </Typography>
              ) : null}
            </div>
          ) : (
            <Typography as="p" size="body-s" color="text-secondary">
              {t('unsupported')}
            </Typography>
          )}
        </>
      )}

      <Modal
        isShown={pending !== null}
        onClose={close}
        title={pending?.kind === 'remove' ? t('confirm.removeTitle') : t('confirm.addTitle')}
        size="s"
        secondaryAction={{ label: tCommon('actions.cancel'), onClick: close }}
        primaryAction={{
          label: pending?.kind === 'remove' ? t('confirm.removeSubmit') : t('confirm.addSubmit'),
          palette: pending?.kind === 'remove' ? 'danger' : 'primary',
          disabled: !proofReady || busy,
          onClick: () => {
            void submit();
          },
        }}
      >
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <Typography as="p" size="body-s" color="text-secondary">
            {pending?.kind === 'remove'
              ? t('confirm.removeBody', { name: pending.passkey.name })
              : t('confirm.addBody')}
          </Typography>
          {!askProof ? (
            <Typography as="p" size="body-s" color="text-secondary">
              {t('confirm.alreadyConfirmed')}
            </Typography>
          ) : needs && !needs.password && !needs.code ? (
            <Typography as="p" size="body-s" color="text-secondary">
              {t('confirm.recentSignIn')}
            </Typography>
          ) : null}
          <Typography as="p" size="body-s" color="text-secondary" role="status">
            {modalNotice ?? ''}
          </Typography>
          {modalError ? (
            <Alert palette="danger" title={t('actionFailed')} description={modalError} />
          ) : null}
          {askProof && needs?.password ? (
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
          ) : null}
          {askProof && needs?.code ? (
            <Field label={t('confirm.code')} hint={t('confirm.codeHint')}>
              <Input
                autoComplete="one-time-code"
                value={code}
                onChange={(event) => {
                  setCode(event.target.value);
                  setModalError(undefined);
                }}
              />
            </Field>
          ) : null}
        </form>
      </Modal>
    </section>
  );
}
