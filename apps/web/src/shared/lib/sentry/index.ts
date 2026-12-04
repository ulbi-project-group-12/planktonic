// Pure settings, safe in every runtime. The SDK init lives in instrumentation.ts (server) and
// instrumentation-client.ts (browser) next to app/, where Next.js looks for them.
export {
  baseInitOptions,
  parseSentryConfig,
  readSentryConfig,
  scrubBreadcrumb,
  scrubEvent,
  scrubUrl,
  SENTRY_META_NAME,
  SENTRY_TUNNEL_PATH,
  serializeSentryConfig,
  type SentryRuntimeConfig,
} from './sentry-config';
export { reportError } from './report-error';
