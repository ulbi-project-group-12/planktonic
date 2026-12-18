'use client';

import type { ReactNode } from 'react';
import { AdminModeTimer } from './admin-mode-timer';
import { AdminNav } from './admin-nav';

/** The admin area's own chrome: the section nav and the Admin Mode deadline. */
export function AdminChrome({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <div className="flex min-h-full flex-col">
      <div className="border-border flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b px-6 py-1 desktop-s:px-8">
        <AdminNav />
        <AdminModeTimer />
      </div>
      {children}
    </div>
  );
}
