import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { WebSignInProvidersResponse } from '@app/contracts';
import type { Env } from '../../../core/config/env.js';
import { AppleIdentityTokenVerifier } from '../apple/apple-identity-token.verifier.js';
import { GoogleIdTokenVerifier } from '../google/google-id-token.verifier.js';
@Injectable()
export class WebProvidersService {
  constructor(
    private readonly google: GoogleIdTokenVerifier,
    private readonly apple: AppleIdentityTokenVerifier,
    private readonly config: ConfigService<Env, true>,
  ) {}
  all(): WebSignInProvidersResponse {
    const uri = this.config.get('APPLE_SIGNIN_WEB_REDIRECT_URI', { infer: true });
    return {
      google: this.google.webClientId() !== null,
      apple: this.apple.servicesId() !== null && uri !== undefined,
      appleWebRedirectUri: uri ?? null,
    };
  }
}
