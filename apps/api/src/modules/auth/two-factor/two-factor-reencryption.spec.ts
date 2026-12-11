import { describe, expect, it } from 'vitest';
import { countRecoveryCodesByVersion } from './two-factor-reencryption.js';

describe('two-factor re-encryption recovery-code report', () => {
  it('counts unused recovery codes per key version, legacy unprefixed hashes as v1', () => {
    const digest = 'a'.repeat(64);
    expect(
      countRecoveryCodesByVersion([digest, `v1:${digest}`, `v2:${digest}`, `v2:${digest}`, digest]),
    ).toEqual({ v1: 3, v2: 2 });
    expect(countRecoveryCodesByVersion([])).toEqual({});
  });
});
