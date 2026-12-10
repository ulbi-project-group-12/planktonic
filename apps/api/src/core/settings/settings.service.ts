import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import { SettingsBus } from './settings.bus.js';
import { type SettingKey, type SettingValue, SETTINGS } from './settings.registry.js';
import { SettingsRepository } from './settings.repository.js';
import {
  assertEnvLocks,
  envView,
  type RawEnvironment,
  type ResolvedSetting,
  resolveSetting,
  type SettingOverride,
} from './settings.resolve.js';

/** The raw environment the env locks are read from; `process.env` unless a test overrides it. */
export const SETTINGS_ENVIRONMENT = Symbol('SETTINGS_ENVIRONMENT');

type ChangeListener = (keys: ReadonlySet<SettingKey>) => void;

/**
 * The system settings of this process (UL-545, ADR-0007 §5), for api and worker alike.
 *
 * Reads are synchronous, from an in-memory snapshot of `system_settings`. The snapshot is reloaded
 * whole: at start, on every `settings:changed` message (another process committed a change: well
 * under 2 s), when the subscriber reconnects to Redis (messages may have been lost), and at the
 * latest every SETTINGS_SNAPSHOT_MAX_AGE_SECONDS (≤ 60 s) in case pub/sub dropped one. A worker
 * reads the snapshot at the start of each job, so a job always sees one consistent value.
 */
@Injectable()
export class SettingsService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(SettingsService.name);
  private overrides = new Map<string, SettingOverride>();
  private resolved = new Map<SettingKey, ResolvedSetting>();
  private timer?: NodeJS.Timeout;
  private reloading?: Promise<void>;
  private reloadAgain = false;
  private readonly listeners = new Set<ChangeListener>();

  constructor(
    private readonly repository: SettingsRepository,
    private readonly bus: SettingsBus,
    private readonly config: ConfigService<Env, true>,
    @Inject(SETTINGS_ENVIRONMENT) private readonly raw: RawEnvironment,
  ) {}

  private envObject?: Env;

  /** The validated env, as registry defaults and checks take it. */
  private env(): Env {
    return (this.envObject ??= envView(this.config));
  }

  async onModuleInit(): Promise<void> {
    assertEnvLocks(this.env(), this.raw);
    this.rebuild(new Map());
    await this.reload();
    // Not awaited: an unreachable Redis must not hold the boot; the snapshot TTL covers until then.
    void this.bus.listen({
      changed: () => void this.reload(),
      reconnected: () => void this.reload(),
    });
    const maxAgeMs = this.config.get('SETTINGS_SNAPSHOT_MAX_AGE_SECONDS', { infer: true }) * 1000;
    this.timer = setInterval(() => void this.reload(), maxAgeMs);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    clearInterval(this.timer);
  }

  /** The current value of a key, from the snapshot. */
  get<K extends SettingKey>(key: K): SettingValue<K> {
    const resolved = this.resolved.get(key) ?? this.resolveOne(key);
    return resolved.value as SettingValue<K>;
  }

  /** Value, source, env lock and override of a key (the admin's view). */
  describe(key: SettingKey): ResolvedSetting {
    return this.resolved.get(key) ?? this.resolveOne(key);
  }

  /** Called with the keys whose value changed after a reload. */
  onChange(listener: ChangeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Reloads the whole snapshot. Calls during a reload coalesce into one more reload after it, so a
   * burst of messages costs two queries, and the last committed state is always read.
   */
  reload(): Promise<void> {
    if (this.reloading) {
      this.reloadAgain = true;
      return this.reloading;
    }
    this.reloading = (async () => {
      try {
        this.reloadAgain = false;
        do {
          this.rebuild(await this.repository.listOverrides());
        } while (this.takeReloadAgain());
      } catch (error) {
        // Keep serving the last snapshot: a database blip must not reset settings to defaults.
        const reason = error instanceof Error ? error.message : String(error);
        this.logger.warn(`System settings were not reloaded (${reason}); keeping the snapshot`);
      } finally {
        this.reloading = undefined;
      }
    })();
    return this.reloading;
  }

  /** Whether a reload was asked for meanwhile; clears the request. */
  private takeReloadAgain(): boolean {
    const again = this.reloadAgain;
    this.reloadAgain = false;
    return again;
  }

  private resolveOne(key: SettingKey): ResolvedSetting {
    return resolveSetting(key, this.env(), this.raw, this.overrides.get(key));
  }

  private rebuild(overrides: Map<string, SettingOverride>): void {
    this.overrides = overrides;
    const changed = new Set<SettingKey>();
    const next = new Map<SettingKey, ResolvedSetting>();
    for (const key of Object.keys(SETTINGS) as SettingKey[]) {
      const resolved = this.resolveOne(key);
      next.set(key, resolved);
      const before = this.resolved.get(key);
      if (before && JSON.stringify(before.value) !== JSON.stringify(resolved.value))
        changed.add(key);
    }
    this.resolved = next;
    if (changed.size === 0) return;
    for (const listener of this.listeners) {
      try {
        listener(changed);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.logger.error(`A settings change listener failed: ${reason}`);
      }
    }
  }
}
