'use client';

import { usePathname, useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useEffect, useRef } from 'react';
import { routes } from '@/shared/config';
import { Tabs } from '@/shared/ui';

const SECTIONS = ['overview', 'users', 'workspaces', 'settings', 'journal', 'models'] as const;
type AdminSection = (typeof SECTIONS)[number];

const sectionRoutes: Record<AdminSection, string | undefined> = {
  overview: routes.admin(),
  users: routes.adminUsers(),
  workspaces: routes.adminWorkspaces(),
  settings: routes.adminSettings(),
  journal: routes.adminJournal(),
  // The section of a later ticket (UL-549): the nav shows it disabled.
  models: undefined,
};

/** A card belongs to the tab of its list; `/admin` itself is the overview. */
function sectionOf(pathname: string): AdminSection {
  const nested = (['users', 'workspaces', 'settings', 'journal'] as const).find((section) => {
    const href = sectionRoutes[section] ?? '';
    return pathname === href || pathname.startsWith(`${href}/`);
  });
  return nested ?? 'overview';
}

/** The sections of the platform admin (UL-546); sections without a route stay disabled. */
export function AdminNav() {
  const t = useTranslations('admin.nav');
  const pathname = usePathname();
  const router = useRouter();
  const section = sectionOf(pathname);
  const navRef = useRef<HTMLElement>(null);

  // On a phone the row scrolls sideways: the selected section must not start out of view.
  useEffect(() => {
    const tab = navRef.current?.querySelector('[data-state="active"]');
    // jsdom has no scrollIntoView.
    if (tab && 'scrollIntoView' in tab) tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [section]);

  return (
    <nav
      ref={navRef}
      aria-label={t('title')}
      // The padding keeps the focus ring inside the scroll box.
      className="max-w-full min-w-0 overflow-x-auto p-1 [&_[role=tab]]:shrink-0 [&_[role=tab]]:whitespace-nowrap"
    >
      <Tabs
        variant="underline"
        // Arrows must not open sections on the way: opening a list is journaled (UL-564).
        activationMode="manual"
        tabs={SECTIONS.map((value) => ({
          value,
          label: t(value),
          disabled: sectionRoutes[value] === undefined,
        }))}
        value={section}
        onValueChange={(value) => {
          const href = sectionRoutes[value as AdminSection];
          if (href) router.push(href);
        }}
      />
    </nav>
  );
}
