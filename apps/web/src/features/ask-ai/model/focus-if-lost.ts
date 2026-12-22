/**
 * Focuses `target` only when nothing else has the focus: a button that was disabled or removed
 * under the focus leaves it on the page or on the dialog around `target`, or on itself.
 */
export function focusIfLost(target: HTMLElement | null): void {
  const active = document.activeElement;
  if (active === null || active.contains(target) || active.matches(':disabled')) target?.focus();
}
