/**
 * Focuses `target` only when nothing else has the focus: a button that was disabled or removed
 * under the focus leaves it on the page or on the dialog around `target`, or on itself. Tells
 * whether it did.
 */
export function focusIfLost(target: HTMLElement | null): boolean {
  const active = document.activeElement;
  if (active === target) return false;
  if (active && !active.contains(target) && !active.matches(':disabled')) return false;
  target?.focus();
  return true;
}
