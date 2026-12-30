import { useEffect, useRef, useState } from 'react';
import { onRepeatedLink } from '@/shared/config';

/**
 * How many times a link to the message whose address is already open was pressed (UL-1080).
 * `isOnItsWay`: the page is still being taken there, so the press asks for nothing new.
 */
export function useRepeatedLink(isOnItsWay: () => boolean): number {
  const [presses, setPresses] = useState(0);
  const isOnItsWayRef = useRef(isOnItsWay);
  useEffect(() => {
    isOnItsWayRef.current = isOnItsWay;
  });
  useEffect(
    () =>
      onRepeatedLink(() => {
        if (!isOnItsWayRef.current()) setPresses((count) => count + 1);
      }),
    [],
  );
  return presses;
}
