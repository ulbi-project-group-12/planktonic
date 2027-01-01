import { render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KeepHeight } from './keep-height';

/** jsdom has no layout: the rows are 300 tall, any other state 36. */
beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    return {
      height: this.textContent === 'rows' ? 300 : this.textContent === '' ? 0 : 36,
    } as DOMRect;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('KeepHeight (UL-1115)', () => {
  const state = (isOut: boolean, isExact = false) => (
    <KeepHeight isOut={isOut} isExact={isExact}>
      <p>{isOut ? 'loading' : 'rows'}</p>
    </KeepHeight>
  );
  const box = (container: HTMLElement) => container.firstElementChild as HTMLElement;

  it('holds nothing before the first load', () => {
    const { container, rerender } = render(state(true));
    rerender(state(true));
    expect(box(container).style.minHeight).toBe('');
  });

  it('holds the height the rows had until they are back', () => {
    const { container, rerender } = render(state(false));
    rerender(state(true));
    expect(box(container).style.minHeight).toBe('300px');
    rerender(state(true));
    expect(box(container).style.minHeight).toBe('300px');
    rerender(state(false));
    expect(box(container).style.minHeight).toBe('');
  });

  it('holds it exactly when other lists follow', () => {
    const { container, rerender } = render(state(false, true));
    rerender(state(true, true));
    expect(box(container).style.height).toBe('300px');
    rerender(state(false, true));
    expect(box(container).style.height).toBe('');
  });

  it('holds no height of a list that was empty: its error could not be seen (UL-1120)', () => {
    const list = (isOut: boolean) => (
      <KeepHeight isOut={isOut} isExact>
        {isOut ? <p>failed</p> : null}
      </KeepHeight>
    );
    const { container, rerender } = render(list(false));
    rerender(list(true));
    expect(box(container).style.height).toBe('');
  });
});
