/**
 * Whether the AI panel is offered (UL-401). Off unless the deployment says exactly `true`:
 * it stays off until the AI spending limits (UL-386, UL-1074) are in. Read on the server per request;
 * only yes or no reaches the browser.
 */
export function isAiPanelEnabled(flag: string | undefined): boolean {
  return flag === 'true';
}
