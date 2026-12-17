import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { appConfigModule } from '../../../core/config/config.module.js';
import type { Env } from '../../../core/config/env.js';
import {
  TwoFactorKeyRotationRepository,
  twoFactorKeyRotationRepositoryProviders,
} from './two-factor-key-rotation.repository.js';
import { TwoFactorKeyRotationService } from './two-factor-key-rotation.service.js';

/**
 * Standalone module of the operational key-rotation entry point (dist/reencrypt-two-factor.js).
 * Factories name every dependency explicitly: the development command runs through tsx, whose
 * transpiler does not emit constructor type metadata for Nest to inject from.
 */
@Module({
  imports: [appConfigModule()],
  providers: [
    ...twoFactorKeyRotationRepositoryProviders,
    {
      provide: TwoFactorKeyRotationService,
      useFactory: (repository: TwoFactorKeyRotationRepository, config: ConfigService<Env, true>) =>
        new TwoFactorKeyRotationService(repository, config),
      inject: [TwoFactorKeyRotationRepository, ConfigService],
    },
  ],
})
export class TwoFactorKeyRotationModule {}
