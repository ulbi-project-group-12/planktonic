import type { SettingsService } from '../../core/settings/settings.service.js';

type AiSwitchState = 'on' | 'off' | 'unknown';

/**
 * Whether the AI assistant is offered: a new request is accepted, and the workspace answer says so
 * (`aiEnabled`). The one place that reads the switch. From memory, as this process knows it.
 */
export function aiOffered(settings: Pick<SettingsService, 'get'>): boolean {
  return settings.get('ai.enabled');
}

/**
 * The admin's switch `ai.enabled`, before a text goes to a provider. It may wait some seconds for a
 * fresh read of the settings.
 * `unknown`: the settings were never read, or not within the limit of ADR-0007, so the switch may
 * have changed since. Nothing may be sent then: only `on` is a permission.
 */
export async function aiSwitchState(
  settings: Pick<SettingsService, 'ensureFresh' | 'isFresh' | 'get'>,
): Promise<AiSwitchState> {
  await settings.ensureFresh();
  return aiSwitchNow(settings);
}

/** The same from memory, without a wait: for a check between the last read of a text and its call. */
export function aiSwitchNow(settings: Pick<SettingsService, 'isFresh' | 'get'>): AiSwitchState {
  if (!settings.isFresh()) return 'unknown';
  return aiOffered(settings) ? 'on' : 'off';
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
