import type { PasskeyAuthenticationCredential } from '@app/contracts';
import {
  type PublicKeyCredentialRequestOptionsJSON,
  startAuthentication,
  WebAuthnError,
} from '@simplewebauthn/browser';
import { authPasskeyLoginOptions, signInWithPasskey } from '@/shared/api';

/**
 * A ceremony the person ended or that was replaced: they closed the prompt or it timed out
 * (`NotAllowedError`), or a newer ceremony aborted this one (`AbortError`, also when the page
 * leaves). Shown softly or not at all, never as a red alert.
 */
export function isPasskeyCancel(error: unknown): boolean {
  const names = new Set<string>();
  if (error instanceof Error) names.add(error.name);
  if (error instanceof WebAuthnError && error.cause instanceof Error) names.add(error.cause.name);
  if (error instanceof WebAuthnError && error.code === 'ERROR_CEREMONY_ABORTED') return true;
  return names.has('NotAllowedError') || names.has('AbortError');
}

/** Where a passkey sign-in failed: before the prompt (options), in it, or at the api. */
export class PasskeyStageError extends Error {
  readonly stage: 'options' | 'ceremony' | 'sign_in';
  readonly original: unknown;

  constructor(stage: 'options' | 'ceremony' | 'sign_in', original: unknown) {
    super(`Passkey sign-in failed at ${stage}`);
    this.name = 'PasskeyStageError';
    this.stage = stage;
    this.original = original;
  }
}

export type PasskeyStage = PasskeyStageError['stage'];

/**
 * One passkey sign-in: fresh options from the api (a single-use challenge), the browser's
 * prompt, or with `autofill` the passkeys in the email field's suggestions (conditional UI), then
 * the session. Resolves false when another tab's sign-out or sign-in won the race.
 *
 * `signal`: a request stopped while its options were on the way never starts its ceremony, which
 * would abort whatever ceremony runs by then (the library allows one at a time). `onCeremony`
 * reports whether this request's ceremony is the one running.
 */
export async function passkeySignIn({
  autofill,
  signal,
  onCeremony,
}: {
  autofill: boolean;
  signal?: AbortSignal;
  onCeremony?: (running: boolean) => void;
}): Promise<boolean> {
  let optionsJSON: PublicKeyCredentialRequestOptionsJSON;
  try {
    // The contract's shape is the WebAuthn JSON form the library takes.
    optionsJSON = (await authPasskeyLoginOptions())
      .options as PublicKeyCredentialRequestOptionsJSON;
  } catch (error) {
    throw new PasskeyStageError('options', error);
  }
  if (signal?.aborted) {
    throw new PasskeyStageError('ceremony', new DOMException('Stopped', 'AbortError'));
  }
  let credential: PasskeyAuthenticationCredential;
  onCeremony?.(true);
  try {
    credential = (await startAuthentication({
      optionsJSON,
      useBrowserAutofill: autofill,
    })) as PasskeyAuthenticationCredential;
  } catch (error) {
    throw new PasskeyStageError('ceremony', error);
  } finally {
    onCeremony?.(false);
  }
  try {
    return (await signInWithPasskey(credential)).accepted;
  } catch (error) {
    throw new PasskeyStageError('sign_in', error);
  }
}
