import type { ToastAction, ToastPalette } from './toast';

/** Toast input for the imperative `toast()` call. */
interface ToastInput {
  palette?: ToastPalette;
  title: string;
  description?: string;
  action?: ToastAction;
  /** Auto-dismiss, ms — defaults to 15000 (DEFAULT_TOAST_DURATION_MS). */
  duration?: number;
  /**
   * Escape closes the toast only when the focus is in it, for one that holds the only copy of
   * something. The key goes on to the page.
   */
  keepOnEscape?: boolean;
  /** Called once, when the toast has left the store, whatever closed it. */
  onRemoved?: () => void;
}

interface ToastRecord extends ToastInput {
  id: string;
  /** false — the toast closes (plays the hide animation), then is removed from the store. */
  open: boolean;
}

let toasts: ToastRecord[] = [];
let counter = 0;
const listeners = new Set<() => void>();

/** Hide animation duration — after it the toast is removed from the store. */
const TOAST_EXIT_MS = 180;

/** Default auto-dismiss: the toast goes away on its own unless explicitly closed. */
const DEFAULT_TOAST_DURATION_MS = 15000;

const timers = new Set<number>();

function after(ms: number, run: () => void): void {
  const timer = window.setTimeout(() => {
    timers.delete(timer);
    run();
  }, ms);
  timers.add(timer);
}

function emit() {
  listeners.forEach((listener) => {
    listener();
  });
}

/** Shows a toast via the nearest <Toaster />; returns id for dismissToast. */
function toast(input: ToastInput): string {
  counter += 1;
  const id = String(counter);
  toasts = [...toasts, { ...input, id, open: true }];
  emit();
  // own auto-dismiss timer: the Radix timer is unreliable in controlled mode,
  // so it is disabled in Toaster (duration={Infinity}) and only the store closes the toast
  after(input.duration ?? DEFAULT_TOAST_DURATION_MS, () => {
    dismissToast(id);
  });
  return id;
}

/** Hides a toast by id: close animation first, then removal from the store. */
function dismissToast(id: string): void {
  toasts = toasts.map((record) => (record.id === id ? { ...record, open: false } : record));
  emit();
  after(TOAST_EXIT_MS, () => {
    // Gone already when it was dismissed twice: by hand and then by its timer.
    const removed = toasts.find((record) => record.id === id);
    toasts = toasts.filter((record) => record !== removed);
    emit();
    removed?.onRemoved?.();
  });
}

/** For the test set-up only: no toast and no timer outlives the test that showed it. */
function resetToasts(): void {
  timers.forEach((timer) => {
    window.clearTimeout(timer);
  });
  timers.clear();
  const removed = toasts;
  toasts = [];
  emit();
  for (const { onRemoved } of removed) onRemoved?.();
}

/** Subscription for useSyncExternalStore. */
function subscribeToasts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Snapshot of the toast list. */
function getToasts(): ToastRecord[] {
  return toasts;
}

/** Server snapshot for useSyncExternalStore: no toasts on the server.
 *  Must be stable by reference — otherwise React complains about "should be cached". */
const SERVER_TOASTS: ToastRecord[] = [];

function getServerToasts(): ToastRecord[] {
  return SERVER_TOASTS;
}

export {
  DEFAULT_TOAST_DURATION_MS,
  dismissToast,
  getServerToasts,
  getToasts,
  resetToasts,
  subscribeToasts,
  toast,
  type ToastInput,
  type ToastRecord,
};
