'use client';

import { Component, createContext, createRef, type ReactNode, use } from 'react';
import { cn } from '@/shared/lib';
import { Typography } from '../typography';

const ConcealedContext = createContext(false);

/**
 * Whether the content around is concealed. For what a concealed part shows outside itself, in a
 * window over the page: the class does not reach there.
 */
export function useIsConcealed(): boolean {
  return use(ConcealedContext);
}

/** Inside concealed content all is concealed, whatever a part of it says of itself. */
function Told({ isConcealed, children }: { isConcealed: boolean; children: ReactNode }) {
  const isAroundConcealed = use(ConcealedContext);
  return <ConcealedContext value={isConcealed || isAroundConcealed}>{children}</ConcealedContext>;
}

/** Why a window over concealed content waits. Its place is always kept: no button moves (UL-836). */
export function WaitingNote({ isShown, children }: { isShown: boolean; children: string }) {
  return (
    <Typography as="div" role="status" size="caption" color="text-secondary">
      {isShown ? (
        <span key="shown">{children}</span>
      ) : (
        <span key="kept" aria-hidden className="invisible">
          {children}
        </span>
      )}
    </Typography>
  );
}

/** What could not get its focus back yet: another `Conceal` still hides it. */
let waitingForFocus: HTMLElement | null = null;

interface ConcealProps {
  isConcealed: boolean;
  className?: string;
  children: ReactNode;
}

/**
 * Takes content off the screen without unmounting it (UL-1120): it is not drawn, copied, focused or
 * read out, but keeps its size, its scroll position and the state of its fields. What the person
 * typed there can stay in view: the class `visible` on a descendant shows it again.
 *
 * The browser takes the focus from what is concealed. It goes back there afterwards, unless the
 * person has put it somewhere else meanwhile. Of two nested ones the last to show it gives it back.
 *
 * A class: only `getSnapshotBeforeUpdate` sees the focus before the update.
 */
export class Conceal extends Component<ConcealProps> {
  private readonly ref = createRef<HTMLDivElement>();
  private focused: HTMLElement | null = null;

  override getSnapshotBeforeUpdate(previous: ConcealProps): null {
    if (previous.isConcealed || !this.props.isConcealed) return null;
    const active = document.activeElement;
    this.focused =
      active instanceof HTMLElement && this.ref.current?.contains(active) === true ? active : null;
    return null;
  }

  override componentDidUpdate(previous: ConcealProps): void {
    if (!previous.isConcealed || this.props.isConcealed) return;
    const focused =
      this.focused ?? (this.ref.current?.contains(waitingForFocus) ? waitingForFocus : null);
    this.focused = null;
    if (!focused) return;
    waitingForFocus = null;
    if (!focused.isConnected || document.activeElement !== document.body) return;
    focused.focus({ preventScroll: true });
    if (document.activeElement === document.body) waitingForFocus = focused;
  }

  override render() {
    const { isConcealed, className, children } = this.props;
    return (
      <Told isConcealed={isConcealed}>
        <div ref={this.ref} className={cn(isConcealed && 'invisible', className)}>
          {children}
        </div>
      </Told>
    );
  }
}
