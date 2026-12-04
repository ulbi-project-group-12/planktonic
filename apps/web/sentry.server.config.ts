import * as Sentry from '@sentry/nextjs';
import { baseInitOptions, readSentryConfig } from '@/shared/lib/sentry';

const config = readSentryConfig(process.env);

// Integrations that would put user content or noise into events: console lines as breadcrumbs,
// local variables of stack frames, release-health sessions GlitchTip does not use. Same set as
// the api (UL-176).
const DROPPED_INTEGRATIONS = new Set([
  'Console',
  'LocalVariables',
  'LocalVariablesAsync',
  'ProcessSession',
]);

if (config) {
  Sentry.init({
    ...baseInitOptions(config),
    integrations: (defaults) =>
      defaults.filter((integration) => !DROPPED_INTEGRATIONS.has(integration.name)),
  });
}
