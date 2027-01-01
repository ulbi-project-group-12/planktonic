'use client';

import { Component, createRef, type ReactNode } from 'react';
import { cn } from '@/shared/lib';

interface KeepHeightProps {
  /** The content has given way to a loading or an error state. Before a first load it holds nothing. */
  isOut: boolean;
  /**
   * For a list among others: exactly the height it had, so that what is below never moves; a state
   * that is taller is cut. Without it the state may take more, and stays in view while scrolled.
   */
  isExact?: boolean;
  className?: string;
  children: ReactNode;
}

/**
 * Holds the height that the content had for as long as it is out (UL-1115), so that the scroll
 * position survives and no link or button below moves under the pointer (UL-836).
 *
 * A class: only `getSnapshotBeforeUpdate` can measure what the same update takes away.
 */
export class KeepHeight extends Component<KeepHeightProps> {
  private readonly ref = createRef<HTMLDivElement>();

  override getSnapshotBeforeUpdate(previous: KeepHeightProps): number | null {
    if (previous.isOut || !this.props.isOut) return null;
    return this.ref.current?.getBoundingClientRect().height ?? null;
  }

  override componentDidUpdate(
    _previous: KeepHeightProps,
    _state: unknown,
    height: number | null,
  ): void {
    const { style } = this.ref.current ?? {};
    if (!style) return;
    // A list that was empty holds nothing: in no height its error could not be seen.
    if (height) style[this.props.isExact ? 'height' : 'minHeight'] = `${String(height)}px`;
    else if (!this.props.isOut) {
      style.height = '';
      style.minHeight = '';
    }
  }

  override render() {
    const { isOut, isExact = false, className, children } = this.props;
    return (
      <div
        ref={this.ref}
        className={cn(
          isOut ? (isExact ? 'overflow-hidden' : '*:sticky *:top-0') : 'empty:hidden',
          className,
        )}
      >
        {children}
      </div>
    );
  }
}
