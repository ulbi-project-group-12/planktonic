'use client';

import { useSyncExternalStore } from 'react';
import { isAppleMobile, isStandaloneDisplay } from '@/shared/lib/pwa';

/** Remembers that the visitor closed the hint, per browser. */
export const INSTALL_HINT_DISMISSED_KEY = 'ios-install-hint-dismissed';

const listeners = new Set<() => void>();
// Covers a browser that refuses localStorage: the hint stays closed until the page reloads.
let dismissedInMemory = false;

function readDismissed(): boolean {
  try {
    return localStorage.getItem(INSTALL_HINT_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * Whether the iPhone/iPad install hint should show: an iOS or iPadOS browser tab (not the
 * installed app) whose visitor has not closed the hint yet.
 */
export function shouldShowIosInstallHint(): boolean {
  if (typeof window === 'undefined') return false;
  if (!isAppleMobile(navigator.userAgent, navigator.maxTouchPoints)) return false;
  if (isStandaloneDisplay()) return false;
  return !readDismissed();
}

/** Hides the hint in this tab and every later visit of this browser. */
export function dismissIosInstallHint(): void {
  try {
    localStorage.setItem(INSTALL_HINT_DISMISSED_KEY, '1');
  } catch {
    // Private mode or a full storage: the hint still hides until the next page load.
  }
  dismissedInMemory = true;
  for (const listener of listeners) listener();
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  // Another tab closing the hint, or the page switching to the installed-app display.
  window.addEventListener('storage', onChange);
  const standalone = window.matchMedia('(display-mode: standalone)');
  standalone.addEventListener('change', onChange);
  return () => {
    listeners.delete(onChange);
    window.removeEventListener('storage', onChange);
    standalone.removeEventListener('change', onChange);
  };
}

const getSnapshot = () => !dismissedInMemory && shouldShowIosInstallHint();
// The server cannot know the device: the hint appears only after hydration.
const getServerSnapshot = () => false;

export function useIosInstallHint(): { visible: boolean; dismiss: () => void } {
  const visible = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  return { visible, dismiss: dismissIosInstallHint };
}

/** Test-only: forgets an in-memory dismissal between cases. */
export function resetIosInstallHintForTests(): void {
  dismissedInMemory = false;
}
