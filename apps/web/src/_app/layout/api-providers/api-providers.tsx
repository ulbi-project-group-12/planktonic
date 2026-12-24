'use client';

import { QueryClientProvider } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { type ReactNode, useEffect, useState } from 'react';
import { useChannelAccessEvents, useUnreadEvents } from '@/entities/channel';
import { useNotificationEvents } from '@/entities/notification';
import { useTaskRealtimeEvents } from '@/entities/task';
import { usePresenceEvents, useWorkspaceChangedEvents } from '@/entities/workspace';
import {
  createQueryClient,
  ensurePushBinding,
  ensureSessionHandlers,
  ensureSocketSession,
} from '@/shared/api';
import { Button } from '@/shared/ui';

/** App-wide socket listeners that need the query client; rendered inside its provider. */
function LiveAccessEvents() {
  useChannelAccessEvents();
  useTaskRealtimeEvents();
  usePresenceEvents();
  useWorkspaceChangedEvents();
  useUnreadEvents();
  useNotificationEvents();
  return null;
}

export function ApiProviders({ children }: { children: ReactNode }) {
  // Opt-in and development only: `pnpm dev` with NEXT_PUBLIC_API_MOCKING=true serves every
  // REST request from the MSW mock set, so screens work without the api.
  const mocking =
    process.env.NODE_ENV === 'development' && process.env.NEXT_PUBLIC_API_MOCKING === 'true';
  const t = useTranslations('common');
  const [queryClient] = useState(() => createQueryClient());
  const [mockState, setMockState] = useState<'starting' | 'ready' | 'failed'>('starting');

  useEffect(() => {
    ensureSessionHandlers();
    // One socket per tab, connected while somebody is signed in (UL-184). The mocks answer REST
    // only, so with them there is no api to open a socket to.
    if (!mocking) ensureSocketSession();
    // Web push follows the signed-in account (UL-361); the mocks have no push routes.
    if (!mocking) ensurePushBinding();
  }, [mocking]);

  useEffect(() => {
    if (!mocking || mockState !== 'starting') return;

    let active = true;
    // Dev-only knobs for the mock set itself (UL-546): NEXT_PUBLIC_API_MOCKING_ADMIN=platform_admin
    // opens the admin area, ..._ADMIN_TTL=<minutes> shortens the mode (e.g. 1 to watch it expire).
    const adminRole = process.env.NEXT_PUBLIC_API_MOCKING_ADMIN;
    const adminTtl = Number(process.env.NEXT_PUBLIC_API_MOCKING_ADMIN_TTL);
    // Loaded on demand: MSW and faker never reach a page that does not mock.
    void import('@/shared/api-mocks')
      .then(({ startApiMocks }) =>
        startApiMocks({
          options: {
            admin:
              adminRole === 'platform_admin'
                ? {
                    role: 'platform_admin',
                    ...(Number.isFinite(adminTtl) && adminTtl > 0
                      ? { modeTtlMinutes: adminTtl }
                      : {}),
                  }
                : undefined,
          },
        }),
      )
      .then(
        () => {
          if (active) setMockState('ready');
        },
        () => {
          if (active) setMockState('failed');
        },
      );
    return () => {
      active = false;
    };
  }, [mocking, mockState]);

  return (
    <QueryClientProvider client={queryClient}>
      {mocking ? null : <LiveAccessEvents />}
      {mocking && mockState === 'starting' ? (
        <p role="status">{t('apiMocks.starting')}</p>
      ) : mocking && mockState === 'failed' ? (
        <div>
          <p role="alert">{t('apiMocks.failed')}</p>
          <Button
            type="button"
            onClick={() => {
              setMockState('starting');
            }}
          >
            {t('actions.retry')}
          </Button>
        </div>
      ) : (
        children
      )}
    </QueryClientProvider>
  );
}
