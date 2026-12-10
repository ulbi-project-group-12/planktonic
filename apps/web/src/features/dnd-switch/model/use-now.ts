import { useEffect, useState } from 'react';

/**
 * Re-renders every `step` ms, so the header drops an end that has passed without a reload: the
 * mode expires on the server by itself and nothing announces it.
 */
export function useNow(step = 30_000): Date {
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    const timer = setInterval(() => {
      setNow(new Date());
    }, step);
    return () => {
      clearInterval(timer);
    };
  }, [step]);

  return now;
}
