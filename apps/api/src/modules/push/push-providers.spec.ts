import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ApnsClient } from './apns.client.js';
import { FcmClient } from './fcm.client.js';
import { createPushProviders } from './push-providers.js';

const ecPem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
  type: 'pkcs8',
  format: 'pem',
});
const rsaPem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
  type: 'pkcs8',
  format: 'pem',
});

const apns = {
  APNS_KEY_ID: 'KEY1234567',
  APNS_TEAM_ID: 'TEAM123456',
  APNS_BUNDLE_ID: 'app.example.ios',
  APNS_PRIVATE_KEY: ecPem,
};
const fcm = {
  FCM_PROJECT_ID: 'demo-project',
  FCM_CLIENT_EMAIL: 'push@demo-project.iam.gserviceaccount.com',
  FCM_PRIVATE_KEY: rsaPem,
};

describe('createPushProviders', () => {
  it('builds nothing without keys', () => {
    expect(createPushProviders({ NODE_ENV: 'production' })).toEqual({});
  });

  it('builds each platform that has its keys', () => {
    const both = createPushProviders({ NODE_ENV: 'production', ...apns, ...fcm });
    expect(both.IOS).toBeInstanceOf(ApnsClient);
    expect(both.ANDROID).toBeInstanceOf(FcmClient);

    const iosOnly = createPushProviders({ NODE_ENV: 'production', ...apns });
    expect(Object.keys(iosOnly)).toEqual(['IOS']);
  });
});
