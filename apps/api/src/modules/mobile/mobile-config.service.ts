import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { MobileConfigResponse, MobilePlatform, MobilePlatformConfig } from '@app/contracts';
import type { Env } from '../../core/config/env.js';

/** The native apps' minimum versions and store pages, from the environment (UL-493). */
@Injectable()
export class MobileConfigService {
  constructor(private readonly config: ConfigService<Env, true>) {}

  platform(platform: MobilePlatform): MobilePlatformConfig {
    // Blank is still treated as unset (defence in depth; ConfigService reads only the validated
    // env since UL-585).
    const read = (name: keyof Env): string | undefined => {
      const value: unknown = this.config.get(name, { infer: true });
      return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
    };
    return platform === 'ios'
      ? {
          minVersion: read('MOBILE_MIN_VERSION_IOS') ?? '0.0.0',
          storeUrl: read('MOBILE_STORE_URL_IOS') ?? null,
        }
      : {
          minVersion: read('MOBILE_MIN_VERSION_ANDROID') ?? '0.0.0',
          storeUrl: read('MOBILE_STORE_URL_ANDROID') ?? null,
        };
  }

  all(): MobileConfigResponse {
    return { ios: this.platform('ios'), android: this.platform('android') };
  }
}
