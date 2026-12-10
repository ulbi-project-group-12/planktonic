import { describe, expect, it } from 'vitest';
import { parseTrustedProxies, trustProxyFor } from './trusted-proxies.js';

describe('parseTrustedProxies', () => {
  it('matches the named ranges as proxy-addr defines them', () => {
    const trusted = parseTrustedProxies('loopback,linklocal,uniquelocal');
    for (const address of [
      '127.0.0.1',
      '127.8.8.8',
      '::1',
      '169.254.1.1',
      'fe80::1',
      '10.20.30.40',
      '172.18.0.3',
      '192.168.1.1',
      'fd00::1',
    ]) {
      expect(trusted?.(address), address).toBe(true);
    }
    for (const address of ['8.8.8.8', '172.32.0.1', '2001:db8::1', 'not-an-ip']) {
      expect(trusted?.(address), address).toBe(false);
    }
  });

  it('matches single addresses and IPv4 and IPv6 ranges', () => {
    const trusted = parseTrustedProxies('173.245.48.0/20, 2400:cb00::/32 ,203.0.113.7');
    expect(trusted?.('173.245.63.255')).toBe(true);
    expect(trusted?.('173.245.64.0')).toBe(false);
    expect(trusted?.('2400:cb00:1::1')).toBe(true);
    expect(trusted?.('2400:cb01::1')).toBe(false);
    expect(trusted?.('203.0.113.7')).toBe(true);
    expect(trusted?.('203.0.113.8')).toBe(false);
  });

  it('checks an IPv4-mapped IPv6 peer as its IPv4 address', () => {
    const trusted = parseTrustedProxies('172.16.0.0/12');
    expect(trusted?.('::ffff:172.18.0.3')).toBe(true);
    expect(trusted?.('::FFFF:8.8.8.8')).toBe(false);
  });

  it('keeps the family of an IPv4-mapped IPv6 range, in either spelling', () => {
    for (const range of ['::ffff:172.16.0.0/108', '::ffff:ac10:0/108']) {
      const trusted = parseTrustedProxies(range);
      expect(trusted?.('172.18.0.3'), range).toBe(true);
      expect(trusted?.('::ffff:172.18.0.3'), range).toBe(true);
      expect(trusted?.('172.32.0.1'), range).toBe(false);
    }
  });

  it.each([['constructor'], ['__proto__'], ['toString'], ['hasOwnProperty']])(
    'rejects the inherited name %s instead of throwing',
    (value) => {
      expect(parseTrustedProxies(value)).toBeNull();
    },
  );

  it.each([[''], [' , '], ['true'], ['10.0.0.0/33'], ['::/129'], ['10.0.0.0/x'], ['a.example']])(
    'rejects %j',
    (value) => {
      expect(parseTrustedProxies(value)).toBeNull();
    },
  );
});

describe('trustProxyFor', () => {
  it('trusts nobody without a list or API_BEHIND_TRAEFIK', () => {
    expect(trustProxyFor({})).toBeUndefined();
    expect(trustProxyFor({ API_BEHIND_TRAEFIK: 'false' })).toBeUndefined();
  });

  it('trusts one Docker-network proxy for API_BEHIND_TRAEFIK alone', () => {
    const trust = trustProxyFor({ API_BEHIND_TRAEFIK: 'true' });
    expect(trust?.('172.18.0.3', 0)).toBe(true);
    expect(trust?.('172.18.0.4', 1)).toBe(false);
    // A public peer is never a proxy, unlike the old `trust proxy 1`.
    expect(trust?.('203.0.113.7', 0)).toBe(false);
  });

  it('trusts listed addresses within the hop count only', () => {
    const trust = trustProxyFor({
      API_TRUSTED_PROXIES: 'uniquelocal,162.158.0.0/15',
      API_TRUSTED_PROXY_HOPS: 3,
    });
    expect(trust?.('172.18.0.3', 0)).toBe(true);
    expect(trust?.('172.19.0.2', 1)).toBe(true);
    expect(trust?.('162.158.1.1', 2)).toBe(true);
    // A Cloudflare address one hop further (a Worker's request) is the client, not a proxy.
    expect(trust?.('162.158.1.1', 3)).toBe(false);
    expect(trust?.('203.0.113.7', 2)).toBe(false);
  });

  it('treats blank values as unset, as the raw environment may pass them', () => {
    expect(trustProxyFor({ API_TRUSTED_PROXIES: '' })).toBeUndefined();
    const trust = trustProxyFor({
      API_BEHIND_TRAEFIK: 'true',
      API_TRUSTED_PROXIES: ' ',
      API_TRUSTED_PROXY_HOPS: '' as unknown as number,
    });
    expect(trust?.('172.18.0.3', 0)).toBe(true);
    expect(trust?.('172.18.0.3', 1)).toBe(false);
  });

  it('takes a hop count passed as the raw string', () => {
    const trust = trustProxyFor({
      API_TRUSTED_PROXIES: 'uniquelocal',
      API_TRUSTED_PROXY_HOPS: '2' as unknown as number,
    });
    expect(trust?.('172.18.0.3', 1)).toBe(true);
    expect(trust?.('172.18.0.3', 2)).toBe(false);
  });

  it('throws on an invalid list, without echoing it', () => {
    expect(() => trustProxyFor({ API_TRUSTED_PROXIES: 'secret-ish' })).toThrow(
      /^API_TRUSTED_PROXIES is invalid$/,
    );
  });
});
