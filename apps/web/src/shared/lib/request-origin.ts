const FALLBACK_ORIGIN = 'http://localhost:3000';

// A host name or an IPv6 literal, with an optional port: nothing that could smuggle a path,
// credentials or a second URL into the origin.
const HOST_PATTERN = /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;

function firstValue(value: string | null): string | undefined {
  const first = value?.split(',')[0]?.trim();
  return first === '' ? undefined : first;
}

/**
 * The public origin the visitor used, e.g. `https://app.example.com`, for absolute URLs in
 * metadata (og:image). Behind the edge, Traefik passes the public `Host` through and sets
 * `X-Forwarded-Proto: https`; only the hosts its router lists reach the web container, so
 * the same image serves staging, production and the apex without build-time config.
 * Falls back to localhost when the headers are missing or malformed.
 */
export function getRequestOrigin(headers: Pick<Headers, 'get'>): string {
  // `Host`, not `X-Forwarded-Host`: Traefik routes on `Host` and passes it through, so it is
  // always one of the stack's own hosts, while a forwarded header is whatever the client sent.
  const host = firstValue(headers.get('host'));
  if (host === undefined || !HOST_PATTERN.test(host)) return FALLBACK_ORIGIN;
  const forwardedProto = firstValue(headers.get('x-forwarded-proto'))?.toLowerCase();
  const proto = forwardedProto === 'https' || forwardedProto === 'http' ? forwardedProto : 'http';
  // The pattern only checks the shape; the URL parser rejects what it lets through but no
  // URL can hold (port 99999, a malformed IPv6 literal), which would otherwise throw later in
  // `new URL(origin)` (metadataBase, the /set-locale redirect).
  try {
    return new URL(`${proto}://${host}`).origin;
  } catch {
    return FALLBACK_ORIGIN;
  }
}
