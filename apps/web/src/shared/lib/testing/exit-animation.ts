import { onTestFinished, vi } from 'vitest';

/**
 * Test-only: a window that closes stays in the page with `data-state="closed"`, as during its exit
 * animation in a browser, until the test ends. jsdom runs no animations, so radix removes it at once.
 */
export function holdExitAnimation(): void {
  const original = window.getComputedStyle.bind(window);
  const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
    const styles = original(element, pseudo);
    if (element.getAttribute('role') !== 'dialog') return styles;
    return new Proxy(styles, {
      get: (target, name) => {
        // Radix waits for the end of an animation that starts with the change of state.
        if (name === 'animationName') return element.getAttribute('data-state') ?? 'none';
        const value: unknown = Reflect.get(target, name, target);
        return typeof value === 'function' ? (value.bind(target) as unknown) : value;
      },
    });
  });
  onTestFinished(() => {
    spy.mockRestore();
  });
}
