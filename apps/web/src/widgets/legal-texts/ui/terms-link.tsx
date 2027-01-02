'use client';

import { type ReactNode, useEffect, useRef, useState } from 'react';
import { TermsDialog } from './terms-dialog';

/** Opens the terms of use in a dialog and takes the focus back when it closes. */
export function TermsLink({
  id,
  onAccept,
  children,
}: {
  id?: string;
  /** What "accept" in the dialog does; without it the dialog is only for reading. */
  onAccept?: () => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const linkRef = useRef<HTMLButtonElement>(null);
  const wasOpenRef = useRef(false);
  useEffect(() => {
    if (wasOpenRef.current && !open) linkRef.current?.focus();
    wasOpenRef.current = open;
  }, [open]);

  return (
    <>
      <button
        type="button"
        id={id}
        ref={linkRef}
        onClick={() => {
          setOpen(true);
        }}
        className="cursor-pointer text-brand-primary underline-offset-2 outline-none transition-colors hover:underline focus-visible:ring-2 focus-visible:ring-brand-ring dark:text-brand-text"
      >
        {children}
      </button>
      <TermsDialog
        isShown={open}
        onClose={() => {
          setOpen(false);
        }}
        onAccept={
          onAccept &&
          (() => {
            onAccept();
            setOpen(false);
          })
        }
      />
    </>
  );
}
