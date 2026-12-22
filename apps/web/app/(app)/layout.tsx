import type { ReactNode } from 'react';
import { connection } from 'next/server';
import { AppLayout } from '@/_app/layout';
import { isAiPanelEnabled } from '@/shared/config';

export default async function Layout({ children }: Readonly<{ children: ReactNode }>) {
  // One image serves every stack: the flag is read per request, never at build time.
  await connection();
  return <AppLayout aiPanel={isAiPanelEnabled(process.env.AI_PANEL_ENABLED)}>{children}</AppLayout>;
}
