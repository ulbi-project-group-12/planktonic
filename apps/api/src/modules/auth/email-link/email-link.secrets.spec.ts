import { EMAIL_LINK_CODE_PATTERN, EMAIL_LINK_TOKEN_PATTERN } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import {
  digestsEqual,
  generateLinkCode,
  generateLinkToken,
  hashLinkCode,
  hashLinkToken,
} from './email-link.secrets.js';

describe('sign-in link secrets', () => {
  it('generates tokens and codes the contract accepts', () => {
    for (let index = 0; index < 50; index++) {
      expect(generateLinkToken()).toMatch(EMAIL_LINK_TOKEN_PATTERN);
      expect(generateLinkCode()).toMatch(EMAIL_LINK_CODE_PATTERN);
    }
  });

  it('binds a code hash to its link and to the secret', () => {
    const hash = hashLinkCode('secret', 'link-1', '123456');
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(digestsEqual(hash, hashLinkCode('secret', 'link-1', '123456'))).toBe(true);
    expect(digestsEqual(hash, hashLinkCode('secret', 'link-2', '123456'))).toBe(false);
    expect(digestsEqual(hash, hashLinkCode('other', 'link-1', '123456'))).toBe(false);
  });

  it('hashes tokens to sha256 hex and compares only equal-length digests', () => {
    expect(hashLinkToken('a')).toBe(
      'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb',
    );
    expect(digestsEqual('ab', 'abcd')).toBe(false);
    expect(digestsEqual('', '')).toBe(false);
  });
});
