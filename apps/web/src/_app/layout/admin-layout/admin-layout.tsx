import type { ReactNode } from 'react';
import { AdminAccess } from './admin-access';

/** Everything in `app/(app)/admin` is behind the platform-admin gate (UL-546). */
export function AdminLayout({ children }: Readonly<{ children: ReactNode }>) {
  return <AdminAccess>{children}</AdminAccess>;
}
