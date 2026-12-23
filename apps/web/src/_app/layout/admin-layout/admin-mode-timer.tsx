'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import {
  getSessionStamp,
  getAdminModeQueryKey,
  isApiError,
  useAdminExitMode,
  useAdminMode,
  useApiErrorText,
} from '@/shared/api';
import { Button, Typography } from '@/shared/ui';

const TICK_MS = 1_000;
/** After the local deadline, re-probe this often while the api (its clock) still says active. */
const EXPIRED_RECHECK_MS = 5_000;

function formatRemaining(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes)}:${String(seconds).padStart(2, '0')}`;
}

/**
 * The Admin Mode countdown and its exit button (UL-546, ADR-0007 §4). Reaching zero does not
 * wait for a failing request: the probe is invalidated, its fresh answer ({active:false}) drops
 * the gate back to the code screen, and the api would refuse the next platform call anyway.
 */
export function AdminModeTimer() {
  const t = useTranslations('admin.mode');
  const tCommon = useTranslations('common');
  const apiErrorText = useApiErrorText();
  const queryClient = useQueryClient();
  const mode = useAdminMode();
  const exit = useAdminExitMode({
    mutation: {
      onMutate: () => ({ session: getSessionStamp() }),
      onSuccess: async (result, _variables, sent) => {
        if (sent.session !== getSessionStamp()) return;
        await queryClient.cancelQueries({ queryKey: getAdminModeQueryKey() });
        if (sent.session !== getSessionStamp()) return;
        queryClient.setQueryData(getAdminModeQueryKey(), result);
      },
    },
  });

  const expiresAt = mode.data?.expiresAt;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => {
      setNow(Date.now());
    }, TICK_MS);
    return () => {
      window.clearInterval(id);
    };
  }, []);

  const remaining = expiresAt ? Math.max(0, Date.parse(expiresAt) - now) : 0;
  const expired = expiresAt !== undefined && expiresAt !== null && remaining <= 0;
  // At the local zero, re-probe; a browser clock ahead of the api's gets `active:true` back, so
  // keep re-probing until the api closes the mode (or a new deadline unsets `expired`).
  useEffect(() => {
    if (!expired) return;
    // `cancelRefetch: false`: a slow probe is not restarted by the next tick, so it can land.
    const probe = () =>
      void queryClient.invalidateQueries(
        { queryKey: getAdminModeQueryKey() },
        { cancelRefetch: false },
      );
    probe();
    const id = window.setInterval(probe, EXPIRED_RECHECK_MS);
    return () => {
      window.clearInterval(id);
    };
  }, [expired, queryClient]);

  if (expiresAt === undefined || expiresAt === null) return null;

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
      <Typography as="p" size="body-s" color="text-secondary">
        {t('remaining', { time: formatRemaining(remaining) })}
      </Typography>
      <Button
        variant="secondary"
        size="s"
        loading={exit.isPending}
        onClick={() => {
          exit.mutate();
        }}
      >
        {t('exit')}
      </Button>
      {exit.isError ? (
        <Typography as="p" size="body-s" color="danger" role="alert">
          {t('exitFailed', {
            reason: isApiError(exit.error) ? apiErrorText(exit.error) : tCommon('errors.network'),
          })}
        </Typography>
      ) : null}
    </div>
  );
}
