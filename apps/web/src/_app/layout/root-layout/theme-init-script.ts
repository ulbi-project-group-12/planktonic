import { THEME_STORAGE_KEY } from '@/features/theme-switch';

/**
 * Generates the inline script that runs before the first paint.
 * It is fully self-contained: no imports, no React, no external dependencies.
 *
 * The landing at the domain root always follows the system theme (UL-584): the theme switch
 * lives only in the app, so a stored choice is ignored there (and left untouched).
 */
export function getThemeInitScript(storageKey: string = THEME_STORAGE_KEY): string {
  return (
    `(function(k){` +
    `var t;` +
    `try{if(location.pathname!=='/')t=localStorage.getItem(k);}catch(e){}` +
    `if(t!=='light'&&t!=='dark'){` +
    `try{t=window.matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light';}catch(e){t='light';}` +
    `}` +
    `try{` +
    `document.documentElement.classList.toggle('dark',t==='dark');` +
    `document.documentElement.style.colorScheme=t;` +
    `}catch(e){}` +
    `})(${JSON.stringify(storageKey)})`
  );
}
