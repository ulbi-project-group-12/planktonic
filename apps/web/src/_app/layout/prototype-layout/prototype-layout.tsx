import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import type { ReactNode } from 'react';
import { isPrototypesEnabled } from '@/shared/config';

/**
 * Answers 404 unless the prototype routes are enabled (UL-471). Staging and production run one
 * image, so the flag is read per request: `connection()` keeps `process.env` from being read at
 * build time.
 */
export async function assertPrototypesEnabled(): Promise<void> {
  await connection();
  if (!isPrototypesEnabled(process.env.ENABLE_PROTOTYPES, process.env.NODE_ENV)) notFound();
}

/** Layout of every prototype and demo route folder. */
export async function PrototypeLayout({ children }: { children: ReactNode }) {
  await assertPrototypesEnabled();
  return children;
}
