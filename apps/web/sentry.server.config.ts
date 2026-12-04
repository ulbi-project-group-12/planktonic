import * as Sentry from '@sentry/nextjs';
import { baseInitOptions, readSentryConfig, SENTRY_TUNNEL_PATH } from '@/shared/lib/sentry';

const config = readSentryConfig(process.env);

if (config) {
  Sentry.init({
    ...baseInitOptions(config),
    integrations: [
      // Our own route (app/monitoring) answers the tunnel requests, so the SDK does not hook the
      // HTTP server; the path keeps those requests out of the SDK's own instrumentation.
      Sentry.serveTunnelIntegration({ intercept: false, path: SENTRY_TUNNEL_PATH }),
    ],
  });
}
