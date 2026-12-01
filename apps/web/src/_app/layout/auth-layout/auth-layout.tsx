import Link from 'next/link';
import type { ReactNode } from 'react';
import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { LocaleSwitcher } from '@/features/locale-switch';
import { ThemeSwitcher } from '@/features/theme-switch';
import { routes } from '@/shared/config';

export function AuthLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <div className="flex h-svh flex-col overflow-hidden">
      <header className="flex h-16 items-center justify-between border-b border-line bg-surface px-4">
        <Link
          href={routes.home()}
          className="flex items-center gap-2 rounded-button px-2 py-1 text-fg-primary outline-none focus-visible:ring-3 focus-visible:ring-brand-ring"
        >
          <span
            aria-hidden
            className="flex size-8 items-center justify-center rounded-button bg-brand-primary text-caption font-bold text-on-brand"
          >
            pl
          </span>
          <span className="text-body-s font-bold">{PRODUCT_DISPLAY_NAME}</span>
        </Link>
        <div className="flex items-center gap-2">
          <LocaleSwitcher />
          <ThemeSwitcher />
        </div>
      </header>
      {/* A block, not a flex row: a page <main> must take the full width to centre its card. */}
      <div className="min-h-0 flex-1 overflow-auto">{children}</div>
    </div>
  );
}
