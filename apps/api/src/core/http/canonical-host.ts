import type { ConfigService } from '@nestjs/config';
import { appPublicUrl, type Env } from '../config/env.js';

export interface HostRequest {
  headers: { host?: string; 'x-forwarded-host'?: string };
}

const HOST_HEADER_PATTERN = /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*\.?|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const LOOPBACK_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function hostnameOf(host: string): string | undefined {
  if (!HOST_HEADER_PATTERN.test(host)) return undefined;
  try {
    return new URL(`http://${host}`).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * The nonce cookie of a GitHub flow is host-only, so a flow must start on the canonical host.
 * Without a configured public URL (local development) every host is accepted; with one, a
 * missing Host header is left to the platform/proxy rather than rejected here.
 */
export function isCanonicalHost(
  config: ConfigService<Env, true>,
  request: HostRequest,
  ip: string,
): boolean {
  // Blank counts as unset: compose passes an unset variable as '' (see appPublicUrl).
  const APP_PUBLIC_URL = config.get('APP_PUBLIC_URL', { infer: true });
  if (!APP_PUBLIC_URL?.trim()) return true;
  const requestHost = browserHost(config, request, ip);
  if (requestHost === undefined) return true;
  const requestName = hostnameOf(requestHost);
  if (requestName === undefined) return false;
  return requestName === new URL(appPublicUrl({ APP_PUBLIC_URL })).hostname.toLowerCase();
}

/**
 * Next.js development rewrites use `changeOrigin`, so the API sees its own loopback Host while
 * the browser's original host is in `X-Forwarded-Host`. That header is client-controlled on a
 * direct request, so trust it only for the local rewrite shape: a loopback peer, a loopback API
 * Host and no trusted-edge mode. Traefik preserves the public Host in production instead.
 */
function browserHost(
  config: ConfigService<Env, true>,
  request: HostRequest,
  ip: string,
): string | undefined {
  const host = request.headers.host;
  if (host === undefined) return undefined;
  const behindTraefik = config.get('API_BEHIND_TRAEFIK', { infer: true }) === 'true';
  const hostName = hostnameOf(host);
  const localRewrite =
    !behindTraefik &&
    hostName !== undefined &&
    LOOPBACK_HOSTS.has(hostName) &&
    LOOPBACK_IPS.has(ip);
  const forwardedHost = request.headers['x-forwarded-host'];
  if (localRewrite && forwardedHost !== undefined && !forwardedHost.includes(',')) {
    return forwardedHost;
  }
  return host;
}
