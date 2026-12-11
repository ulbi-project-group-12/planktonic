import type { Env } from '../../core/config/env.js';
import type { PushPlatform } from '../../generated/prisma/client.js';
import { ApnsClient } from './apns.client.js';
import { FcmClient } from './fcm.client.js';
import type { PushProvider } from './push-provider.js';

export const PUSH_PROVIDERS = Symbol('PUSH_PROVIDERS');

export type PushProviders = Partial<Record<PushPlatform, PushProvider>>;

type PushEnv = Pick<
  Env,
  | 'NODE_ENV'
  | 'APNS_KEY_ID'
  | 'APNS_TEAM_ID'
  | 'APNS_BUNDLE_ID'
  | 'APNS_PRIVATE_KEY'
  | 'APNS_ENVIRONMENT'
  | 'FCM_PROJECT_ID'
  | 'FCM_CLIENT_EMAIL'
  | 'FCM_PRIVATE_KEY'
>;

/**
 * The push services the server has keys for (UL-497). validateEnv already refused a partial set,
 * so a platform is either fully configured or absent, and an absent one simply gets no pushes.
 */
export function createPushProviders(env: PushEnv): PushProviders {
  const providers: PushProviders = {};
  if (env.APNS_KEY_ID && env.APNS_TEAM_ID && env.APNS_BUNDLE_ID && env.APNS_PRIVATE_KEY) {
    providers.IOS = new ApnsClient({
      keyId: env.APNS_KEY_ID,
      teamId: env.APNS_TEAM_ID,
      bundleId: env.APNS_BUNDLE_ID,
      privateKey: env.APNS_PRIVATE_KEY,
      environment:
        env.APNS_ENVIRONMENT ?? (env.NODE_ENV === 'production' ? 'production' : 'sandbox'),
    });
  }
  if (env.FCM_PROJECT_ID && env.FCM_CLIENT_EMAIL && env.FCM_PRIVATE_KEY) {
    providers.ANDROID = new FcmClient({
      projectId: env.FCM_PROJECT_ID,
      clientEmail: env.FCM_CLIENT_EMAIL,
      privateKey: env.FCM_PRIVATE_KEY,
    });
  }
  return providers;
}
