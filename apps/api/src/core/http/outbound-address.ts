import { BlockList, isIP } from 'node:net';

// Which address typed by a user the server may call (UL-537), after the OWASP SSRF prevention cheat
// sheet. Pure: a name is not resolved here. DNS may change after the check, so whoever connects must
// check the resolved address again with `isPublicAddress`.

function blockList(type: 'ipv4' | 'ipv6', subnets: readonly (readonly [string, number])[]) {
  const list = new BlockList();
  for (const [network, prefix] of subnets) list.addSubnet(network, prefix, type);
  return list;
}

/** The special-purpose IPv4 ranges (RFC 6890 and the IANA registry), multicast and reserved ones. */
const CLOSED_IPV4 = blockList('ipv4', [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  // Azure's internal service, a public address by its range.
  ['168.63.129.16', 32],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
]);

/**
 * Only global unicast is open. That leaves out loopback, link-local, unique local and multicast, and
 * the forms that carry an IPv4 address: `::ffff:10.0.0.1`, `::10.0.0.1`, `64:ff9b::a00:1`.
 */
const GLOBAL_IPV6 = blockList('ipv6', [['2000::', 3]]);
/** Inside it: protocol assignments with Teredo, documentation, 6to4. */
const CLOSED_IPV6 = blockList('ipv6', [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
]);

/**
 * Addresses an operator closes besides, as `address` or `address/prefix`, comma-separated: the public
 * ones of their own servers. Null when an entry is anything else.
 */
export function parseClosedAddresses(value: string | undefined): BlockList | null {
  const list = new BlockList();
  for (const entry of (value ?? '').split(',').map((part) => part.trim())) {
    if (entry === '') continue;
    const [, address = '', prefix] = /^([\da-f.:]+)(?:\/(\d{1,3}))?$/i.exec(entry) ?? [];
    const family = isIP(address);
    const bits = family === 4 ? 32 : 128;
    if (family === 0 || Number(prefix ?? bits) > bits) return null;
    list.addSubnet(address, Number(prefix ?? bits), family === 4 ? 'ipv4' : 'ipv6');
  }
  return list;
}

const NOTHING_MORE = new BlockList();

/** Whether an IP address (without brackets) belongs to the public internet and not to `closed`. */
export function isPublicAddress(address: string, closed = NOTHING_MORE): boolean {
  switch (isIP(address)) {
    case 4:
      return !CLOSED_IPV4.check(address, 'ipv4') && !closed.check(address, 'ipv4');
    case 6:
      return (
        GLOBAL_IPV6.check(address, 'ipv6') &&
        !CLOSED_IPV6.check(address, 'ipv6') &&
        !closed.check(address, 'ipv6')
      );
    default:
      return false;
  }
}

/** Last labels that name a host of an internal network, never of the public one. */
const INTERNAL_ZONES = new Set([
  'localhost',
  'localdomain',
  'local',
  'internal',
  'intranet',
  'private',
  'lan',
  'home',
  'corp',
  'svc',
  'cluster',
  'arpa',
]);

/** Names in a public zone that lead to the metadata of a cloud server. */
const INTERNAL_HOSTS = new Set(['metadata.goog']);

function isPublicHost(hostname: string): boolean {
  const address = hostname.replace(/^\[|\]$/g, '');
  if (isIP(address) !== 0) return isPublicAddress(address);
  const labels = hostname.split('.');
  // A dot at the end leaves an empty last label: a second spelling of a name, never needed.
  const zone = labels.at(-1) ?? '';
  return (
    labels.length > 1 && zone !== '' && !INTERNAL_ZONES.has(zone) && !INTERNAL_HOSTS.has(hostname)
  );
}

/** Hosts an operator lets through by name, as `host` or `host:port`, in the spelling of `URL`. */
export type AllowedHosts = ReadonlySet<string>;

const HOST_ENTRY = /^(\[[\da-f:.]+\]|[a-z\d._-]+)(?::(\d{1,5}))?$/i;

/** Parses `host[:port],…`; null when an entry is anything else (an address, a wildcard, a path). */
export function parseAllowedHosts(value: string | undefined): AllowedHosts | null {
  const hosts = new Set<string>();
  for (const entry of (value ?? '').split(',').map((part) => part.trim())) {
    if (entry === '') continue;
    const [, host, port] = HOST_ENTRY.exec(entry) ?? [];
    if (host === undefined || !URL.canParse(`http://${host}`)) return null;
    if (port !== undefined && (Number(port) < 1 || Number(port) > 65_535)) return null;
    const { hostname } = new URL(`http://${host}`);
    hosts.add(port === undefined ? hostname : `${hostname}:${String(Number(port))}`);
  }
  return hosts;
}

/** An entry without a port means the default port of the scheme only. */
export function isAllowed(url: URL, allowed: AllowedHosts): boolean {
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  return allowed.has(url.host) || allowed.has(`${url.hostname}:${port}`);
}

/**
 * The base address as it is stored, or null when it may not be used. `URL` brings every spelling of
 * an address to one form first (`2130706433`, `0x7f.1`, `127。0。0。1` are all `127.0.0.1`), and that
 * form is what is stored, so the address checked is the address called.
 *
 * An allowed host may use http, any port and an internal name or address. Nobody may put
 * credentials, a query or a fragment into the address.
 */
export function outboundBaseUrl(value: string, allowed: AllowedHosts): string | null {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username !== '' || url.password !== '' || /[?#]/.test(url.href)) return null;
  if (!isAllowed(url, allowed)) {
    if (url.protocol !== 'https:' || !isPublicHost(url.hostname)) return null;
    // Ports below 1024 belong to system services; the default port of https is the empty one.
    if (url.port !== '' && Number(url.port) < 1024) return null;
  }
  return url.href.replace(/\/+$/, '');
}
