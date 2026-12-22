import type { ReactNode } from 'react';

/**
 * The part of the panel that scrolls; what is beside it (messages, buttons) stays in sight. The
 * panel has one height, so nothing moves when an answer or an error arrives. With a `label` the
 * keyboard can reach it: a long question or answer has nothing else to focus.
 */
export function PanelScroll({ label, children }: { label?: string; children: ReactNode }) {
  return (
    <div
      data-slot="ai-panel-scroll"
      role={label ? 'region' : undefined}
      aria-label={label}
      tabIndex={label ? 0 : undefined}
      // The padding is room for the focus rings inside, which the scroll box would cut.
      className="-m-1 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto rounded-md p-1 outline-none focus-visible:ring-3 focus-visible:ring-brand-ring"
    >
      {children}
    </div>
  );
}
