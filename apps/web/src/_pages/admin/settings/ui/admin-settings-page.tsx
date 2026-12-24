'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useEffect, useMemo } from 'react';
import {
  type AdminSettings200SettingsItem as SystemSetting,
  useAdminSettings,
  getAdminSettingsQueryKey,
  hasApiStatus,
  keepRefusedDataOut,
  type RefusalRule,
} from '@/shared/api';
import { Alert, Skeleton, Typography } from '@/shared/ui';
import { SettingRow } from './setting-row';

interface CategoryGroup {
  category: string;
  name: string;
  items: SystemSetting[];
}

/** Keeps the registry order: categories arrive sorted A→O from the api. */
function groupByCategory(settings: SystemSetting[]): CategoryGroup[] {
  const groups = new Map<string, CategoryGroup>();
  for (const setting of settings) {
    const group = groups.get(setting.category);
    if (group) {
      group.items.push(setting);
    } else {
      groups.set(setting.category, {
        category: setting.category,
        name: setting.categoryName,
        items: [setting],
      });
    }
  }
  return [...groups.values()];
}

/** The system settings screen (UL-546): the registry grouped by category A–O. */
/** A refused read takes the cached values: a later 5xx must not show them again (UL-845). */
const settingsRefusals: RefusalRule = {
  covers: (query) => query.queryKey[0] === getAdminSettingsQueryKey()[0],
  refuses: (error) => hasApiStatus(error, 403) || hasApiStatus(error, 404),
};

export function AdminSettingsPage() {
  const t = useTranslations('admin.settings');
  const tCommon = useTranslations('common');
  const settings = useAdminSettings();
  const queryClient = useQueryClient();
  // Never taken out: a read cancelled as the page closes would put the refused values back.
  useEffect(() => {
    keepRefusedDataOut(queryClient, settingsRefusals);
  }, [queryClient]);
  const refused = hasApiStatus(settings.error, 403) || hasApiStatus(settings.error, 404);
  const categoryKey = (category: string) => `categories.${category}` as Parameters<typeof t>[0];
  const groups = useMemo(
    () => (settings.data ? groupByCategory(settings.data.settings) : []),
    [settings.data],
  );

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

      {settings.isPending ? (
        <div className="flex flex-col gap-4" role="status" aria-label={t('loading')}>
          <Skeleton className="h-28 w-full" />
          <Skeleton className="h-28 w-full" />
          <Skeleton className="h-28 w-full" />
        </div>
      ) : settings.error && (!settings.data || refused) ? (
        // A failed read in the background keeps the editors and their unsaved values.
        <Alert
          palette="danger"
          title={t('loadFailed')}
          description={tCommon('errors.connection')}
          action={{
            label: tCommon('actions.retry'),
            onClick: () => {
              void settings.refetch();
            },
          }}
        />
      ) : (
        groups.map((group) => (
          <section
            key={group.category}
            aria-labelledby={`admin-settings-${group.category}`}
            className="flex flex-col gap-2 rounded-xl border border-line bg-surface p-4 desktop-s:p-5"
          >
            <div className="flex items-baseline gap-2">
              <Typography as="h2" size="h6" id={`admin-settings-${group.category}`}>
                {t.has(categoryKey(group.category)) ? t(categoryKey(group.category)) : group.name}
              </Typography>
              <Typography size="micro-s" color="text-muted">
                {group.category}
              </Typography>
            </div>
            <ul className="flex flex-col">
              {group.items.map((setting) => (
                // `version` in the key remounts the row on a saved change, resetting its draft.
                <SettingRow
                  key={`${setting.key}:${String(setting.version ?? 'default')}`}
                  setting={setting}
                />
              ))}
            </ul>
          </section>
        ))
      )}
    </main>
  );
}
