import type { SettingsService } from '../../core/settings/settings.service.js';

/**
 * The admin's switch `ai.enabled` as this process knows it now. `unknown`: no snapshot of the
 * settings has been read yet, so `get` would answer the registry default (on), whatever is stored.
 */
export function aiSwitchState(
  settings: Pick<SettingsService, 'loaded' | 'get'>,
): 'on' | 'off' | 'unknown' {
  if (!settings.loaded) return 'unknown';
  return settings.get('ai.enabled') ? 'on' : 'off';
}

/** The admin switched the AI assistant off (`ai.enabled`): nothing was sent to a model. */
export class AiDisabledError extends Error {
  constructor() {
    super('The AI assistant is switched off');
    this.name = 'AiDisabledError';
  }
}
