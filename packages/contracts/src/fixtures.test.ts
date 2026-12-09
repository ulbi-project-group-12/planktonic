// The shared response fixtures (packages/contracts/fixtures) are decoded by the generated mobile
// clients (UL-491): apps/ios/Packages/APIClient and apps/android/api tests. This test keeps them
// valid against the zod contracts the API answers with, so a fixture cannot drift from the API.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MeResponseSchema } from './auth/me.js';

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8'));
}

describe('mobile client fixtures', () => {
  it.each(['auth-me.json', 'auth-me.locale-null.json'])(
    '%s is a valid /auth/me response',
    (name) => {
      const body = fixture(name);
      // strict: a key the contract does not have would test nothing on the mobile side.
      expect(MeResponseSchema.strict().parse(body)).toEqual(body);
    },
  );
});
