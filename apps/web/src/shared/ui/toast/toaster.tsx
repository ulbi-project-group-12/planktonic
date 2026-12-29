'use client';

import { useRef, useSyncExternalStore } from 'react';
import { Toast, ToastProvider } from './toast';
import { dismissToast, getServerToasts, getToasts, subscribeToasts } from './toast-store';

/**
 * Toast renderer: once at the app root.
 * Shows toasts created by the imperative `toast({...})` call.
 */
function Toaster() {
  // Server snapshot is empty: no toasts on the server, hydration picks up the store on the client
  const toasts = useSyncExternalStore(subscribeToasts, getToasts, getServerToasts);

  /** The toast that radix is about to close for an Escape pressed outside it, and must not. */
  const keptRef = useRef<string | null>(null);

  return (
    <ToastProvider>
      {toasts.map((record) => (
        <Toast
          key={record.id}
          open={record.open}
          onOpenChange={(open) => {
            if (!open && keptRef.current !== record.id) dismissToast(record.id);
          }}
          onEscapeKeyDown={(event) => {
            if (!record.keepOnEscape) return;
            // Inside a toast the key is that toast's own.
            if ((event.target as Element).closest('[data-slot="toast"]')) return;
            // Not `preventDefault`: that would take the key from the whole page. Radix closes the
            // toast right after this call.
            keptRef.current = record.id;
            queueMicrotask(() => {
              keptRef.current = null;
            });
          }}
          palette={record.palette}
          title={record.title}
          description={record.description}
          action={record.action}
          // auto-dismiss owns the store; the Radix timer is disabled in controlled mode
          duration={Infinity}
        />
      ))}
    </ToastProvider>
  );
}

export { Toaster };
