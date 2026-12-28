import { describe, expect, it } from 'vitest';
import { WebProvidersService } from './web-providers.service.js';

const U = 'https://app.example.com/login';
function all(g: string | null, s: string | null, u?: string) {
  const gv = { webClientId: () => g } as never;
  const av = { servicesId: () => s } as never;
  return new WebProvidersService(gv, av, { get: () => u } as never).all();
}
const tuple = (g: string | null, s: string | null, u?: string) => {
  const r = all(g, s, u);
  return [r.google, r.apple, r.appleWebRedirectUri];
};
describe('WebProvidersService', () => {
  it('returns exact public values and no extra fields', () => {
    expect(Object.keys(all('web-id', 'services-id', U))).toHaveLength(3);
    expect(tuple(null, null)).toEqual([false, false, null]);
    expect(tuple('web-id', 'services-id', U)).toEqual([true, true, U]);
    expect(tuple(null, 'services-id', U)).toEqual([false, true, U]);
    expect(tuple('web-id', 'services-id')).toEqual([true, false, null]);
    expect(tuple('web-id', null, U)).toEqual([true, false, U]);
  });
});
