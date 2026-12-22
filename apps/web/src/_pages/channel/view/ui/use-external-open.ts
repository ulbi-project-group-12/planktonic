import { type RefObject, useEffect, useRef } from 'react';

/** Opens a dialog from outside its trigger; `returnTo` gets the focus once it closes. */
export type DialogOpener = (returnTo: HTMLElement | null) => void;

/** False once the layout hides the control, as `⋯` from `desktop-s` up. */
export function isShown(control: HTMLElement): boolean {
  return getComputedStyle(control).display !== 'none';
}

/** Back to the control; if the layout has hidden it, to the channel title, which does nothing. */
export function returnFocus(control: HTMLElement): void {
  const target = isShown(control) ? control : control.closest('header')?.querySelector('h1');
  target?.focus();
}

/**
 * Lets the narrow header's `⋯` menu open a dialog that is mounted next to its own (hidden)
 * trigger, so both layouts share one dialog and its state.
 *
 * The focus is returned here: `Modal` has no `Dialog.Trigger`, so Radix returns it nowhere.
 */
export function useExternalOpen(
  openRef: RefObject<DialogOpener | null> | undefined,
  open: boolean,
  show: () => void,
): void {
  const returnToRef = useRef<HTMLElement | null>(null);
  const showRef = useRef(show);

  useEffect(() => {
    showRef.current = show;
  });

  useEffect(() => {
    if (!openRef) return undefined;
    openRef.current = (returnTo) => {
      returnToRef.current = returnTo;
      showRef.current();
    };
    return () => {
      openRef.current = null;
    };
  }, [openRef]);

  useEffect(() => {
    if (open) return;
    if (returnToRef.current) returnFocus(returnToRef.current);
    returnToRef.current = null;
  }, [open]);

  // Archiving takes the settings dialog away while it is open. If the control is gone too
  // (another channel, another page), this does nothing.
  useEffect(
    () => () => {
      if (returnToRef.current) returnFocus(returnToRef.current);
      returnToRef.current = null;
    },
    [],
  );
}
