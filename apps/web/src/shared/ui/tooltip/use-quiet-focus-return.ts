'use client';

import { useRef, type FocusEvent } from 'react';

/**
 * Keeps a tooltip down when a closing menu or dialog hands focus back to its button, and only
 * then: call `expectReturn` from `onCloseAutoFocus`, put `onFocus` around the tooltip's trigger.
 */
export function useQuietFocusReturn() {
  const returningRef = useRef(false);
  return {
    expectReturn: () => {
      returningRef.current = true;
      // The focus comes back within the same task, or not at all (a right click outside): a flag
      // that stayed up would swallow the tooltip of the user's own next Tab.
      setTimeout(() => {
        returningRef.current = false;
      });
    },
    onFocus: (event: FocusEvent) => {
      // Radix skips its own handler, the one that opens the tooltip.
      if (returningRef.current) event.preventDefault();
    },
  };
}
