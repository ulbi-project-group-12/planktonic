import { type RefObject, useEffect, useRef } from 'react';

/** Opens a dialog from outside its trigger; `returnTo` gets the focus once it closes. */
export type DialogOpener = (returnTo: HTMLElement | null) => void;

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
    returnToRef.current?.focus();
    returnToRef.current = null;
  }, [open]);
}
