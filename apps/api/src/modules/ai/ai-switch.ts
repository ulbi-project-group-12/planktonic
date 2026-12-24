import type { SettingsService } from '../../core/settings/settings.service.js';

/**
 * The admin's switch `ai.enabled`, for the moment right before a text goes to a provider.
 * `unknown`: the settings were never read, or not within the limit of ADR-0007, so the switch may
 * have changed since. Nothing may be sent then: only `on` is a permission.
 */
export async function aiSwitchState(
  settings: Pick<SettingsService, 'ensureFresh' | 'get'>,
): Promise<'on' | 'off' | 'unknown'> {
  if (!(await settings.ensureFresh())) return 'unknown';
  return settings.get('ai.enabled') ? 'on' : 'off';
}

/** The admin switched the AI assistant off (`ai.enabled`): nothing was sent to a model. */
export class AiDisabledError extends Error {
  constructor() {
    super('The AI assistant is switched off');
    this.name = 'AiDisabledError';
  }
}

/** Nobody knows whether the AI assistant is on: nothing was sent, and the job has to wait. */
export class AiSwitchUnknownError extends Error {
  constructor() {
    super('The switch of the AI assistant could not be read');
    this.name = 'AiSwitchUnknownError';
  }
}
