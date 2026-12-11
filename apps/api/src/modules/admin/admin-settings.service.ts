import { Injectable } from '@nestjs/common';
import type { SystemSetting } from '@app/contracts';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../core/config/env.js';
import {
  definitionOf,
  envNameOf,
  SETTING_CATEGORIES,
  SETTINGS,
  type SettingKey,
} from '../../core/settings/settings.registry.js';
import { envView } from '../../core/settings/settings.resolve.js';
import { SettingsService } from '../../core/settings/settings.service.js';
import { type SettingsActor, SettingsWriter } from '../../core/settings/settings.writer.js';

/** The admin's view of the settings registry (UL-545): every key, ENV ones read-only and masked. */
@Injectable()
export class AdminSettingsService {
  constructor(
    private readonly settings: SettingsService,
    private readonly writer: SettingsWriter,
    private readonly config: ConfigService<Env, true>,
  ) {}

  list(): SystemSetting[] {
    return (Object.keys(SETTINGS) as SettingKey[]).map((key) => this.view(key));
  }

  view(key: SettingKey): SystemSetting {
    const definition = definitionOf(key);
    const resolved = this.settings.describe(key);
    const common = {
      key,
      category: definition.category,
      categoryName: SETTING_CATEGORIES[definition.category],
      description: definition.description,
      storage: definition.storage,
      env: envNameOf(key),
    };
    if (definition.storage === 'ENV') {
      const isSet = resolved.value !== null && resolved.value !== undefined;
      const secret = definition.secret === true;
      return {
        ...common,
        // A secret never leaves the api, masked or not: the admin only learns whether it is set.
        value: secret ? null : (resolved.value ?? null),
        defaultValue: null,
        source: 'env',
        lockedByEnv: true,
        readOnly: true,
        secret,
        isSet,
        requiresReason: false,
        version: null,
        updatedAt: null,
        updatedBy: null,
      };
    }
    const env = envView(this.config);
    return {
      ...common,
      value: resolved.value ?? null,
      defaultValue: definition.default(env) ?? null,
      source: resolved.source,
      lockedByEnv: resolved.lockedByEnv,
      readOnly: resolved.lockedByEnv,
      secret: false,
      isSet: true,
      requiresReason: definition.requiresReason === true,
      version: resolved.override?.version ?? null,
      updatedAt: resolved.override?.updatedAt.toISOString() ?? null,
      updatedBy: resolved.override?.updatedBy ?? null,
    };
  }

  async update(actor: SettingsActor, key: string, value: unknown, reason?: string) {
    return this.view(await this.writer.update(actor, key, value, reason));
  }

  async restore(actor: SettingsActor, auditId: string, reason?: string) {
    return this.view(await this.writer.restore(actor, auditId, reason));
  }
}
