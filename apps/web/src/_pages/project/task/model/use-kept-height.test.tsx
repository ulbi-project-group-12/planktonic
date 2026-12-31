import { render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useKeptHeight } from './use-kept-height';

function Block({ isShown }: { isShown: boolean }) {
  const ref = useKeptHeight<HTMLDivElement>(isShown);
  return <div ref={ref} data-testid="block" />;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('keeps the last height, also one that came without a render', () => {
  const resized: (() => void)[] = [];
  const disconnect = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      callback: () => void;
      constructor(callback: () => void) {
        this.callback = callback;
      }
      observe() {
        resized.push(this.callback);
      }
      disconnect = disconnect;
    },
  );
  const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100);
  const { getByTestId, rerender } = render(<Block isShown />);
  height.mockReturnValue(160);
  for (const callback of resized) callback();
  expect(getByTestId('block').style.minHeight).toBe('');
  rerender(<Block isShown={false} />);
  expect(getByTestId('block').style.minHeight).toBe('160px');
  // Not watched while the height is held.
  expect(disconnect).toHaveBeenCalledTimes(1);
  expect(resized).toHaveLength(1);
  rerender(<Block isShown />);
  expect(getByTestId('block').style.minHeight).toBe('');
});
