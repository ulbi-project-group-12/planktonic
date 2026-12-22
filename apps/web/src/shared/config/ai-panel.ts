/**
 * Whether the AI panel is offered (UL-401). Off unless the deployment says exactly `true`: until a
 * worker can answer (UL-397), every question would end in an error. Read on the server per
 * request; only yes or no reaches the browser.
 */
export function isAiPanelEnabled(flag: string | undefined): boolean {
  return flag === 'true';
}
