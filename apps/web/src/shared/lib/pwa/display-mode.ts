/**
 * Whether the page runs as the installed app (UL-360): launched from the home screen or the
 * desktop app icon, in its own window. Chromium and Safari 17+ report the manifest's display
 * mode through the media query; older iOS Safari only sets the non-standard
 * `navigator.standalone`.
 */
export function isStandaloneDisplay(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.matchMedia('(display-mode: standalone)').matches) return true;
  return (window.navigator as Navigator & { standalone?: boolean }).standalone === true;
}

/**
 * Whether the browser runs on iOS or iPadOS, where no browser offers an install prompt and the
 * app is added through Share → Add to Home Screen. iPadOS reports a desktop Mac user agent, so a
 * "Macintosh" with a touch screen counts as an iPad.
 */
export function isAppleMobile(userAgent: string, maxTouchPoints = 0): boolean {
  if (/iPhone|iPad|iPod/.test(userAgent)) return true;
  return userAgent.includes('Macintosh') && maxTouchPoints > 1;
}
