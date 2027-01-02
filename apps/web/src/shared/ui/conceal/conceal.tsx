'use client';

import {
  Component,
  createContext,
  createRef,
  type ReactNode,
  type RefObject,
  use,
  useMemo,
} from 'react';
import { cn } from '@/shared/lib';
import { Typography } from '../typography';

interface Concealed {
  isConcealed: boolean;
  /** Takes care of the focus of a menu that closes because its place is concealed. */
  lendFocus: (opener: HTMLElement | null) => void;
}

const ConcealedContext = createContext<Concealed>({
  isConcealed: false,
  lendFocus: () => undefined,
});

/**
 * Whether the content around is concealed. For what a concealed part shows outside itself, in a
 * window over the page: the class does not reach there.
 */
export function useIsConcealed(): boolean {
  return use(ConcealedContext).isConcealed;
}

/**
 * For `onCloseAutoFocus` of a menu: one that closes as its place is concealed would give the focus to
 * its hidden opener, and the browser to nobody. It goes to Retry there, and to the opener afterwards.
 */
export function useFocusFromMenu(opener: RefObject<HTMLElement | null>) {
  const { isConcealed, lendFocus } = use(ConcealedContext);
  return (event: Event) => {
    if (!isConcealed) return;
    event.preventDefault();
    lendFocus(opener.current);
  };
}

/** Inside concealed content all is concealed, whatever a part of it says of itself. */
function Told({ isConcealed, lendFocus, children }: Concealed & { children: ReactNode }) {
  const around = use(ConcealedContext);
  // The same object, or every row of a feed would render with the page.
  const own = useMemo(() => ({ isConcealed, lendFocus }), [isConcealed, lendFocus]);
  return <ConcealedContext value={around.isConcealed ? around : own}>{children}</ConcealedContext>;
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

  private readonly lendFocus = (opener: HTMLElement | null) => {
    // Nobody has it, or the window around: the person has put it nowhere else.
    if (!document.activeElement?.contains(opener)) return;
    this.focused = opener;
    this.ref.current?.querySelector<HTMLElement>('[data-slot="unconfirmed-retry"]')?.focus();
  };

  override render() {
    const { isConcealed, className, children } = this.props;
    return (
      <Told isConcealed={isConcealed} lendFocus={this.lendFocus}>
        <div ref={this.ref} className={cn(isConcealed && 'invisible', className)}>
          {children}
        </div>
      </Told>
    );
  }
}
