import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  twoFactorKeyRingFromEnv,
  type Env,
  type TwoFactorKeyRing,
} from '../../../core/config/env.js';
import { TwoFactorKeyRotationRepository } from './two-factor-key-rotation.repository.js';
import {
  reencryptTwoFactorSecrets,
  type TwoFactorReencryptionSummary,
} from './two-factor-reencryption.js';

@Injectable()
export class TwoFactorKeyRotationService {
  constructor(
    private readonly repository: TwoFactorKeyRotationRepository,
    private readonly config: ConfigService<Env, true>,
  ) {}

  private keyRing(): TwoFactorKeyRing {
    const keyRing = twoFactorKeyRingFromEnv({
      TWO_FACTOR_ENCRYPTION_KEY: this.config.get('TWO_FACTOR_ENCRYPTION_KEY', { infer: true }),
      TWO_FACTOR_ENCRYPTION_KEYS: this.config.get('TWO_FACTOR_ENCRYPTION_KEYS', { infer: true }),
    });
    if (!keyRing) throw new Error('Two-factor encryption keys are not configured');
    return keyRing;
  }

  rotate(): Promise<TwoFactorReencryptionSummary> {
    return reencryptTwoFactorSecrets(this.repository, this.keyRing());
  }
}
