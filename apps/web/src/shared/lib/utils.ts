import type { KeyboardEvent } from 'react';
import { clsx, type ClassValue } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';

/** Text size names from tokens/text-sizes.css (mockup roles). */
const textSizes = [
  'micro-s',
  'micro',
  'caption',
  'body-xs',
  'body-s',
  'body',
  'body-l',
  'body-xl',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
];

/** Palette color names from tokens/colors.css (design token group/role). */
const palette = [
  'brand-primary',
  'brand-hover',
  'brand-active',
  'brand-subtle',
  'fg-primary',
  'fg-secondary',
  'fg-muted',
  'line',
  'line-strong',
  'app',
  'surface',
  'sunken',
  'overlay',
  'on-brand',
  'success',
  'success-hover',
  'success-active',
  'success-subtle',
  'warning',
  'warning-hover',
  'warning-active',
  'warning-subtle',
  'danger',
  'danger-hover',
  'danger-active',
  'danger-subtle',
  'info',
  'info-hover',
  'info-active',
  'info-subtle',
];

/** Elevation shadow names from tokens/shadows.css (shadow-elevation-1 … 6). */
const shadows = [
  'elevation-1',
  'elevation-2',
  'elevation-3',
  'elevation-4',
  'elevation-5',
  'elevation-6',
];

/**
 * twMerge with our theme: without this, custom `text-caption` / `text-fg-muted`
 * look identical to the merge and evict each other.
 */
const twMerge = extendTailwindMerge({
  extend: {
    // without it `shadow-elevation-1` reads as a shadow color and evicts `shadow-<color>`
    theme: { shadow: shadows },
    classGroups: {
      'font-size': [{ text: textSizes }],
      'text-color': [{ text: palette }],
      'bg-color': [{ bg: palette }],
      'border-color': [{ border: palette }],
      'ring-color': [{ ring: palette }],
    },
  },
});

/** Joins class names and resolves Tailwind conflicts (the last utility wins). */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * How long a pointer press on a control is ignored after the layout under the pointer changed: a
 * tap meant for what was there must not hit what came in its place (UL-855, UL-863). A keyboard
 * press (`event.detail` 0) goes to the focused control and is never ignored.
 */
export const MOVED_PRESS_GUARD_MS = 500;

/**
 * For the `onKeyDown` of a form that creates something: Enter held down would send again and again,
 * and make a separate thing once the meaning of the button has changed. A text area keeps its lines.
 */
export function ignoreHeldEnter(event: KeyboardEvent): void {
  if (event.key !== 'Enter' || !event.repeat) return;
  if (!(event.target instanceof HTMLTextAreaElement)) event.preventDefault();
}
