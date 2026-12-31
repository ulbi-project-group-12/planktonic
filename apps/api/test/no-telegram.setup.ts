// Runs before every spec (vitest.config.ts, vitest.integration.config.ts): no test may reach the real
// Telegram, whatever token the shell or a spec holds (UL-356). A spec stands in for it with a grammY
// transformer, which answers before any request is made; one that forgot gets this error instead.
import https from 'node:https';

export const NO_TELEGRAM = 'A test tried to call the real Telegram: install a transformer';

const request = https.request.bind(https);

// grammY calls through node-fetch, which looks `https.request` up for every call and passes options.
https.request = ((...args: Parameters<typeof https.request>) => {
  const [target] = args as unknown[];
  const host =
    typeof target === 'string'
      ? new URL(target).hostname
      : ((target as { hostname?: string | null; host?: string | null }).hostname ??
        (target as { host?: string | null }).host ??
        '');
  if (/(^|\.)telegram\.org(:\d+)?$/i.test(host)) throw new Error(NO_TELEGRAM);
  return request(...args);
}) as typeof https.request;
