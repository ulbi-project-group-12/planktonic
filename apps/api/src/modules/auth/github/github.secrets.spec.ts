import { describe, expect, it } from 'vitest';
import {
  clearOauthNonceCookie,
  generateCodeVerifier,
  generateNonce,
  generateState,
  generateTicket,
  oauthNonceCookieName,
  oauthNonceCookieValue,
  parseOauthNonceCookie,
  s256Challenge,
} from './github.secrets.js';

const BASE64URL_43 = /^[A-Za-z0-9_-]{43}$/;

describe('generated secrets', () => {
  it('are 43 characters of unpadded base64url', () => {
    for (const generate of [generateState, generateNonce, generateCodeVerifier, generateTicket]) {
      expect(generate()).toMatch(BASE64URL_43);
    }
  });

  it('do not repeat', () => {
    const values = new Set(Array.from({ length: 100 }, () => generateTicket()));
    expect(values.size).toBe(100);
  });
});

describe('s256Challenge', () => {
  it('matches the RFC 7636 appendix B example', () => {
    expect(s256Challenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });

  it('is deterministic and url-safe', () => {
    const challenge = s256Challenge('verifier');
    expect(challenge).toBe(s256Challenge('verifier'));
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe('oauth nonce cookie', () => {
  it('round-trips through the header', () => {
    const header = oauthNonceCookieValue('the-nonce', 'the-state', true);
    expect(parseOauthNonceCookie(header, 'the-state')).toBe('the-nonce');
  });

  it('keys the cookie name on the flow state, so parallel flows never overwrite each other', () => {
    expect(oauthNonceCookieName('aaa')).not.toBe(oauthNonceCookieName('bbb'));
    const first = oauthNonceCookieValue('n1', 'aaa', true);
    const second = oauthNonceCookieValue('n2', 'bbb', true);
    // The browser sends both back; each flow finds only its own nonce.
    const jar = `${first.split(';')[0] ?? ''}; ${second.split(';')[0] ?? ''}`;
    expect(parseOauthNonceCookie(jar, 'aaa')).toBe('n1');
    expect(parseOauthNonceCookie(jar, 'bbb')).toBe('n2');
  });

  it('does not read another flow’s cookie', () => {
    const header = oauthNonceCookieValue('the-nonce', 'the-state', true);
    expect(parseOauthNonceCookie(header, 'another-state')).toBeUndefined();
  });

  it('is lax, httpOnly and scoped to the auth routes', () => {
    const header = oauthNonceCookieValue('n', 's', true);
    expect(header).toContain('SameSite=Lax');
    expect(header).toContain('HttpOnly');
    expect(header).toContain('Path=/api/auth');
    expect(header).toContain('Secure');
    // Lax, never strict: the cookie must ride the navigation back from GitHub.
    expect(header).not.toContain('SameSite=Strict');
  });

  it('drops Secure outside production', () => {
    expect(oauthNonceCookieValue('n', 's', false)).not.toContain('Secure');
  });

  it('parses among other cookies and survives encoded characters', () => {
    expect(parseOauthNonceCookie(`a=1; ${oauthNonceCookieName('s')}=x%2Fy; b=2`, 's')).toBe('x/y');
  });

  it('reads missing, empty and malformed cookies as absent', () => {
    expect(parseOauthNonceCookie(undefined, 's')).toBeUndefined();
    expect(parseOauthNonceCookie('other=1', 's')).toBeUndefined();
    expect(parseOauthNonceCookie(`${oauthNonceCookieName('s')}=`, 's')).toBeUndefined();
    expect(parseOauthNonceCookie(`${oauthNonceCookieName('s')}=%`, 's')).toBeUndefined();
  });

  it('clears with the same scope', () => {
    const clearing = clearOauthNonceCookie('s', true);
    expect(clearing).toContain('Max-Age=0');
    expect(clearing).toContain('SameSite=Lax');
    expect(clearing).toContain('Path=/api/auth');
  });
});
