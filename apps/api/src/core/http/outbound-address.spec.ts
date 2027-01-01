import { describe, expect, it } from 'vitest';
import {
  isPublicAddress,
  outboundBaseUrl,
  parseAllowedHosts,
  parseClosedAddresses,
} from './outbound-address.js';

const NONE = new Set<string>();

describe('outboundBaseUrl', () => {
  it.each([
    ['https://api.example.com/v1', 'https://api.example.com/v1'],
    ['https://api.example.com/v1//', 'https://api.example.com/v1'],
    ['HTTPS://API.Example.com:443', 'https://api.example.com'],
    ['https://api.example.com:8443/v1', 'https://api.example.com:8443/v1'],
    ['https://8.8.8.8/v1', 'https://8.8.8.8/v1'],
    ['https://[2606:4700::1111]/v1', 'https://[2606:4700::1111]/v1'],
  ])('stores %s as %s', (value, stored) => {
    expect(outboundBaseUrl(value, NONE)).toBe(stored);
  });

  it.each([
    'not an address',
    'api.example.com/v1',
    'http://api.example.com/v1',
    'ftp://api.example.com',
    'file:///etc/passwd',
    // Names of an internal network.
    'https://localhost',
    'https://LOCALHOST',
    'https://localhost.',
    'https://app.localhost',
    'https://metadata',
    'https://postgres:5432',
    'https://metadata.google.internal',
    'https://metadata.goog',
    'https://168.63.129.16',
    'https://metadata.google.internal.',
    'https://printer.local',
    'https://kubernetes.default.svc',
    'https://api.default.svc.cluster',
    'https://router.home.arpa',
    'https://api.example.com.',
    // IPv4, in every spelling.
    'https://127.0.0.1',
    'https://127.0.0.1.',
    'https://127.1',
    'https://2130706433',
    'https://0x7f000001',
    'https://0x7f.1',
    'https://0177.0.0.1',
    'https://127。0。0。1',
    'https://１２７.0.0.1',
    'https://%31%32%37.0.0.1',
    'https://0',
    'https://0.0.0.0',
    'https://10.0.0.1',
    'https://100.64.0.1',
    'https://169.254.169.254/latest',
    'https://2852039166',
    'https://172.16.0.1',
    'https://172.31.255.255',
    'https://192.0.0.8',
    'https://192.168.1.1',
    'https://198.18.0.1',
    'https://224.0.0.1',
    'https://255.255.255.255',
    // IPv6, and IPv4 inside it.
    'https://[::]',
    'https://[::1]',
    'https://[0:0:0:0:0:0:0:1]',
    'https://[::ffff:10.0.0.1]',
    'https://[::ffff:8.8.8.8]',
    'https://[::ffff:a00:1]',
    'https://[::127.0.0.1]',
    'https://[64:ff9b::a00:1]',
    'https://[64:ff9b:1::a00:1]',
    'https://[2002:a00:1::]',
    'https://[2001:0:a00:1::1]',
    'https://[2001:db8::1]',
    'https://[fc00::1]',
    'https://[fd12:3456::1]',
    'https://[fe80::1]',
    'https://[fec0::1]',
    'https://[ff02::1]',
    // Credentials, a query, a fragment, a system port.
    'https://user:pw@api.example.com',
    'https://user@api.example.com',
    'https://api.example.com@127.0.0.1',
    'https://api.example.com/v1?key=1',
    'https://api.example.com/v1?',
    'https://api.example.com/v1#a',
    'https://api.example.com:22',
    'https://api.example.com:80',
    'https://api.example.com:0',
  ])('refuses %s', (value) => {
    expect(outboundBaseUrl(value, NONE)).toBeNull();
  });

  it('lets an allowed host use http, its port and an internal address, and nothing more', () => {
    const allowed = parseAllowedHosts('Ollama.internal:11434, 10.0.0.5:8000,[::1]:8000, gateway')!;
    expect(outboundBaseUrl('http://ollama.internal:11434/v1/', allowed)).toBe(
      'http://ollama.internal:11434/v1',
    );
    expect(outboundBaseUrl('http://10.0.0.5:8000/v1', allowed)).toBe('http://10.0.0.5:8000/v1');
    expect(outboundBaseUrl('http://[::1]:8000/v1', allowed)).toBe('http://[::1]:8000/v1');
    expect(outboundBaseUrl('http://gateway/v1', allowed)).toBe('http://gateway/v1');
    expect(outboundBaseUrl('https://gateway/v1', allowed)).toBe('https://gateway/v1');
    for (const refused of [
      'http://ollama.internal/v1',
      'http://ollama.internal:11435/v1',
      'http://sub.ollama.internal:11434',
      'http://10.0.0.6:8000',
      'http://gateway:8080',
      'http://user:pw@gateway',
      'http://gateway/?a=1',
      'ftp://gateway',
      'http://api.example.com',
    ]) {
      expect(outboundBaseUrl(refused, allowed)).toBeNull();
    }
  });
});

describe('parseAllowedHosts', () => {
  it('reads hosts with and without a port', () => {
    expect([...parseAllowedHosts('a.example, 2130706433:80 ,')!]).toEqual([
      'a.example',
      '127.0.0.1:80',
    ]);
    expect(parseAllowedHosts(undefined)!.size).toBe(0);
  });

  it.each([
    'https://a.example',
    'a.example/v1',
    '*.example',
    'a b',
    'u@a.example',
    'a:0',
    'a:70000',
  ])('refuses %s', (value) => {
    expect(parseAllowedHosts(value)).toBeNull();
  });
});

it('isPublicAddress takes addresses only', () => {
  expect(isPublicAddress('1.1.1.1')).toBe(true);
  expect(isPublicAddress('example.com')).toBe(false);
  expect(isPublicAddress('fe80::1%eth0')).toBe(false);
});

describe('parseClosedAddresses', () => {
  it('closes single addresses and ranges', () => {
    const closed = parseClosedAddresses(' 8.8.8.8, 1.1.1.0/24,2606:4700::/32 ,')!;
    for (const address of ['8.8.8.8', '1.1.1.77', '2606:4700::1111'])
      expect(isPublicAddress(address, closed)).toBe(false);
    for (const address of ['8.8.4.4', '1.1.2.1', '2001:4860:4860::8888'])
      expect(isPublicAddress(address, closed)).toBe(true);
  });

  it.each(['example.com', '8.8.8.8/33', '8.8.8', '8.8.8.8/', '2606:4700::/129', '8.8.8.8 1.1.1.1'])(
    'refuses %s',
    (value) => {
      expect(parseClosedAddresses(value)).toBeNull();
    },
  );
});
