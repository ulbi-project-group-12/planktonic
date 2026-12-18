'use client';

import { usePathname, useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { routes } from '@/shared/config';
import { Tabs } from '@/shared/ui';

const SECTIONS = ['settings', 'journal', 'models', 'users'] as const;
type AdminSection = (typeof SECTIONS)[number];

const sectionRoutes: Record<AdminSection, string | undefined> = {
  settings: routes.adminSettings(),
  journal: routes.adminJournal(),
  // Sections of the later tickets (UL-549, UL-564): the nav shows them disabled.
  models: undefined,
  users: undefined,
};

function sectionOf(pathname: string): AdminSection {
  if (pathname.startsWith(routes.adminJournal())) return 'journal';
  return 'settings';
}

/** The sections of the platform admin (UL-546); sections without a route stay disabled. */
export function AdminNav() {
  const t = useTranslations('admin.nav');
  const pathname = usePathname();
  const router = useRouter();

  return (
    <nav aria-label={t('title')} className="min-w-0">
      <Tabs
        variant="underline"
        tabs={SECTIONS.map((section) => ({
          value: section,
          label: t(section),
          disabled: sectionRoutes[section] === undefined,
        }))}
        value={sectionOf(pathname)}
        onValueChange={(value) => {
          const href = sectionRoutes[value as AdminSection];
          if (href) router.push(href);
        }}
      />
    </nav>
  );
}
