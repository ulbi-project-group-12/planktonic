// Who may set the visitor's address (UL-476). Express computes `req.ip` (and so `@Ip()`, which
// every per-IP limit reads) by walking `X-Forwarded-For` from the right, one proxy at a time, for
// as long as the `trust proxy` function says yes. `trust proxy 1` stopped at the edge Traefik, so
// every visitor shared its address; `true` would hand the choice to the client. Here a hop is
// trusted only if it is within the first API_TRUSTED_PROXY_HOPS hops AND its address is on the
// API_TRUSTED_PROXIES list. On the server: hop 0 is the stack's Traefik, hop 1 the edge, hop 2 a
// Cloudflare node, and the address Cloudflare appended is the visitor.
import { BlockList, isIP, isIPv4 } from 'node:net';

/** Express's `trust proxy` function: `addr` is the hop's address, `index` 0 the socket peer. */
export type TrustProxyFn = (addr: string, index: number) => boolean;

type Family = 'ipv4' | 'ipv6';

/** The names proxy-addr (and so Express) understands, with the same ranges. */
const NAMED_RANGES: Readonly<Record<string, readonly string[]>> = {
  loopback: ['127.0.0.1/8', '::1/128'],
  linklocal: ['169.254.0.0/16', 'fe80::/10'],
  uniquelocal: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7'],
};

/** The default when API_BEHIND_TRAEFIK is on and no list is given: the Docker networks only. */
export const DEFAULT_TRUSTED_PROXIES = 'loopback,uniquelocal';

function familyOf(address: string): Family | undefined {
  const version = isIP(address);
  if (version === 4) return 'ipv4';
  if (version === 6) return 'ipv6';
  return undefined;
}

/** `::ffff:10.0.0.1` (a dual-stack socket's view of an IPv4 peer) is checked as `10.0.0.1`. */
function unmapped(address: string): string {
  const match = /^::ffff:(.+)$/i.exec(address);
  return match?.[1] !== undefined && isIPv4(match[1]) ? match[1] : address;
}

/**
 * Adds one entry (`10.0.0.1`, `10.0.0.0/8`, `2400:cb00::/32`); false if it is not one. An entry
 * keeps its own family, so `::ffff:172.16.0.0/108` stays an IPv6 range; BlockList matches IPv4
 * and IPv4-mapped IPv6 addresses against each other's rules.
 */
function addEntry(list: BlockList, entry: string): boolean {
  const [address = '', prefix, extra] = entry.split('/');
  if (extra !== undefined) return false;
  const family = familyOf(address);
  if (family === undefined) return false;
  if (prefix === undefined) {
    list.addAddress(address, family);
    return true;
  }
  if (!/^\d{1,3}$/.test(prefix)) return false;
  const bits = Number(prefix);
  if (bits > (family === 'ipv4' ? 32 : 128)) return false;
  list.addSubnet(address, bits, family);
  return true;
}

/**
 * Parses API_TRUSTED_PROXIES: comma-separated addresses, CIDR ranges and the names `loopback`,
 * `linklocal`, `uniquelocal`. Returns a matcher, or null when any entry is invalid (the caller
 * reports the variable, never the value).
 */
export function parseTrustedProxies(value: string): ((address: string) => boolean) | null {
  const entries = value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  if (entries.length === 0) return null;
  const list = new BlockList();
  for (const entry of entries) {
    const name = entry.toLowerCase();
    // Own keys only: `constructor` or `__proto__` must be an invalid entry, not Object's members.
    const named = Object.hasOwn(NAMED_RANGES, name) ? NAMED_RANGES[name] : undefined;
    const ok = named ? named.every((range) => addEntry(list, range)) : addEntry(list, entry);
    if (!ok) return null;
  }
  return (address) => {
    const plain = unmapped(address);
    const family = familyOf(plain);
    return family !== undefined && list.check(plain, family);
  };
}

export interface TrustedProxyConfig {
  API_BEHIND_TRAEFIK?: 'true' | 'false' | undefined;
  API_TRUSTED_PROXIES?: string | undefined;
  API_TRUSTED_PROXY_HOPS?: number | undefined;
}

/**
 * The `trust proxy` function for this environment, or undefined to trust nobody (the socket peer
 * is the client). A list without API_BEHIND_TRAEFIK still applies; API_BEHIND_TRAEFIK alone means
 * one Docker-network proxy (the local compose stacks).
 */
export function trustProxyFor(config: TrustedProxyConfig): TrustProxyFn | undefined {
  // Blank still counts as unset (defence in depth; ConfigService reads only the validated env
  // since UL-585, where the schema already maps '' to undefined).
  const list = config.API_TRUSTED_PROXIES?.trim() ? config.API_TRUSTED_PROXIES : undefined;
  const value =
    list ?? (config.API_BEHIND_TRAEFIK === 'true' ? DEFAULT_TRUSTED_PROXIES : undefined);
  if (value === undefined) return undefined;
  const trusted = parseTrustedProxies(value);
  if (trusted === null) throw new Error('API_TRUSTED_PROXIES is invalid');
  const rawHops: unknown = config.API_TRUSTED_PROXY_HOPS;
  const hops = rawHops === undefined || rawHops === '' ? 1 : Number(rawHops);
  if (!Number.isInteger(hops) || hops < 1) throw new Error('API_TRUSTED_PROXY_HOPS is invalid');
  return (address, index) => index < hops && trusted(address);
}
