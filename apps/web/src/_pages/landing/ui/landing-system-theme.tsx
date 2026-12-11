'use client';

import { useSystemTheme } from '@/features/theme-switch';

/**
 * The landing has no theme switch (UL-584): it follows the system theme, also when the
 * visitor arrives from the app with another theme chosen there. Renders nothing.
 */
export function LandingSystemTheme() {
  useSystemTheme();
  return null;
}
