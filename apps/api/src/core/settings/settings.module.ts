import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { SettingsBus } from './settings.bus.js';
import { SettingsRepository } from './settings.repository.js';
import { SETTINGS_ENVIRONMENT, SettingsService } from './settings.service.js';
import { SettingsWriter } from './settings.writer.js';

/**
 * System settings (UL-545, ADR-0007 §5): global in the api and the worker, so any service reads a
 * setting with `SettingsService.get(key)`. `SettingsWriter` (admin changes) needs the global
 * AuditModule, which both processes load.
 */
@Global()
@Module({
  imports: [ConfigModule],
  providers: [
    SettingsRepository,
    SettingsBus,
    SettingsService,
    SettingsWriter,
    { provide: SETTINGS_ENVIRONMENT, useValue: process.env },
  ],
  exports: [SettingsService, SettingsWriter],
})
export class SettingsModule {}
