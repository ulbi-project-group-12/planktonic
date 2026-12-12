import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../core/config/env.js';

/** The VAPID identity web push is sent with (UL-361). */
export interface VapidDetails {
  subject: string;
  publicKey: string;
  privateKey: string;
}

/**
 * Web push settings from the environment. The env schema requires the three VAPID variables
 * together, so either all are there or web push is off.
 */
@Injectable()
export class PushConfigService {
  constructor(private readonly config: ConfigService<Env, true>) {}

  /** The full VAPID set, or undefined while web push is not configured. */
  vapid(): VapidDetails | undefined {
    // Blank is still treated as unset (defence in depth; ConfigService reads only the validated
    // env since UL-585).
    const read = (name: keyof Env): string | undefined => {
      const value: unknown = this.config.get(name, { infer: true });
      return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
    };
    const publicKey = read('VAPID_PUBLIC_KEY');
    const privateKey = read('VAPID_PRIVATE_KEY');
    const subject = read('VAPID_SUBJECT');
    if (!publicKey || !privateKey || !subject) return undefined;
    return { subject, publicKey, privateKey };
  }

  /** The key a browser subscribes with; public by design. */
  publicKey(): string | null {
    return this.vapid()?.publicKey ?? null;
  }
}
