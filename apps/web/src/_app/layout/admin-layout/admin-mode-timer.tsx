'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { getAdminModeQueryKey, useAdminExitMode, useAdminMode } from '@/shared/api';
import { Button, Typography } from '@/shared/ui';

const TICK_MS = 1_000;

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
  const queryClient = useQueryClient();
  const mode = useAdminMode();
  const exit = useAdminExitMode({
    mutation: {
      onSuccess: (result) => {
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
  const invalidatedRef = useRef(false);
  useEffect(() => {
    if (expired && !invalidatedRef.current) {
      invalidatedRef.current = true;
      void queryClient.invalidateQueries({ queryKey: getAdminModeQueryKey() });
    }
    if (!expired) invalidatedRef.current = false;
  }, [expired, queryClient]);

  if (expiresAt === undefined || expiresAt === null) return null;

  return (
    <div className="flex shrink-0 items-center gap-3">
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
    </div>
  );
}
