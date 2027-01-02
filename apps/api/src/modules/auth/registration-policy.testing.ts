import { settingsStub } from '../../core/settings/settings.testing.js';
import { type RegistrationPermit, RegistrationPolicy } from './registration-policy.js';

/** A policy with the default settings: everyone may register. */
export const openRegistration = () => new RegistrationPolicy(settingsStub(), {} as never);

/** A permit for a test that calls a repository directly. */
export async function testPermit(email: string): Promise<RegistrationPermit> {
  const decision = await openRegistration().allow({ email });
  if (!decision.ok) throw new Error(decision.reason);
  return decision.permit;
}
