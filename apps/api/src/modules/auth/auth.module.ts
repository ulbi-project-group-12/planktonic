import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { MailModule } from '../../core/mail/mail.module.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueModule } from '../../core/queue/queue.module.js';
import { RateLimitModule } from '../../core/rate-limit/rate-limit.module.js';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { EmailLinkController } from './email-link/email-link.controller.js';
import { GithubController } from './github/github.controller.js';
import { AppleIdentityTokenVerifier } from './apple/apple-identity-token.verifier.js';
import { AppleAuthClient } from './apple/apple.client.js';
import { AppleController } from './apple/apple.controller.js';
import { WebProvidersController } from './web-providers/web-providers.controller.js';
import { WebProvidersService } from './web-providers/web-providers.service.js';
import { AppleAccountRepository } from './apple/apple.repository.js';
import { AppleSignInService } from './apple/apple.service.js';
import { GoogleIdTokenVerifier } from './google/google-id-token.verifier.js';
import { GoogleController } from './google/google.controller.js';
import { GoogleAccountRepository } from './google/google.repository.js';
import { GoogleSignInService } from './google/google.service.js';
import { GithubClient } from './github/github.client.js';
import { GithubOAuthConnection } from './github/github.connection.js';
import { GithubOAuthRepository } from './github/github.repository.js';
import { GithubOAuthService } from './github/github.service.js';
import { LinkedAccountsController } from './github/linked-accounts.controller.js';
import { EmailLinkRepository } from './email-link/email-link.repository.js';
import { EmailLinkService } from './email-link/email-link.service.js';
import { EmailVerificationController } from './email-verification/email-verification.controller.js';
import { EmailVerificationRepository } from './email-verification/email-verification.repository.js';
import { EmailVerificationService } from './email-verification/email-verification.service.js';
import { AccessTokenVerifier } from './access-token.verifier.js';
import { AuthRepository } from './auth.repository.js';
import { AuthGuard } from './guards/auth.guard.js';
import { LoginAttemptsConnection } from './login/login-attempts.connection.js';
import { LoginController } from './login/login.controller.js';
import { LoginRepository } from './login/login.repository.js';
import { LoginService } from './login/login.service.js';
import { LogoutController } from './logout/logout.controller.js';
import { LogoutService } from './logout/logout.service.js';
import { MeController } from './me/me.controller.js';
import { RefreshController } from './refresh/refresh.controller.js';
import { RefreshService } from './refresh/refresh.service.js';
import { SessionIssuer } from './session/session-issuer.js';
import { SessionRepository } from './session/session.repository.js';
import { SessionsController } from './session/sessions.controller.js';
import { ReauthController } from './reauth/reauth.controller.js';
import { ReauthRepository } from './reauth/reauth.repository.js';
import { ReauthService } from './reauth/reauth.service.js';
import { RecentAuthGuard } from './reauth/recent-auth.guard.js';
import { TwoFactorSetupAllowedGuard } from './two-factor/two-factor-setup-allowed.guard.js';
import { PasskeyChallengeConnection } from './passkey/passkey.connection.js';
import { PasskeyController } from './passkey/passkey.controller.js';
import { PasskeyRepository } from './passkey/passkey.repository.js';
import { PasskeyService } from './passkey/passkey.service.js';
import { TwoFactorRecoveryQueue } from './two-factor/two-factor-recovery.queue.js';
import { TwoFactorRecoveryRepository } from './two-factor/two-factor-recovery.repository.js';
import { TwoFactorRecoveryService } from './two-factor/two-factor-recovery.service.js';
import { TwoFactorController } from './two-factor/two-factor.controller.js';
import { TwoFactorRepository } from './two-factor/two-factor.repository.js';
import { TwoFactorService } from './two-factor/two-factor.service.js';
import { SessionsService } from './session/sessions.service.js';
import { RegistrationPolicy } from './registration-policy.js';
import { SignInOptionsController } from './sign-in-options/sign-in-options.controller.js';
import { PasswordPolicyService } from './password-policy.service.js';
import { PasswordResetController } from './password-reset/password-reset.controller.js';
import { PasswordResetRepository } from './password-reset/password-reset.repository.js';
import { PasswordResetService } from './password-reset/password-reset.service.js';
import { PasswordBreachService } from './register/password-breach.service.js';
import { RegisterController } from './register/register.controller.js';
import { RegisterRepository } from './register/register.repository.js';
import { RegisterService } from './register/register.service.js';

@Module({
  imports: [
    ConfigModule,
    JwtModule.register({}),
    MailModule,
    RateLimitModule,
    QueueModule.forFeature(QUEUES.twoFactorRecovery),
  ],
  controllers: [
    RegisterController,
    PasswordResetController,
    LoginController,
    MeController,
    RefreshController,
    LogoutController,
    EmailLinkController,
    EmailVerificationController,
    SessionsController,
    TwoFactorController,
    ReauthController,
    PasskeyController,
    GithubController,
    GoogleController,
    AppleController,
    WebProvidersController,
    SignInOptionsController,
    LinkedAccountsController,
  ],
  providers: [
    PasswordPolicyService,
    RegistrationPolicy,
    PasswordResetService,
    PasswordResetRepository,
    RegisterService,
    PasswordBreachService,
    RegisterRepository,
    LoginService,
    LoginAttemptsConnection,
    LoginRepository,
    AuthRepository,
    AccessTokenVerifier,
    RefreshService,
    LogoutService,
    SessionRepository,
    SessionsService,
    SessionIssuer,
    TwoFactorService,
    TwoFactorRepository,
    TwoFactorRecoveryService,
    TwoFactorRecoveryRepository,
    TwoFactorRecoveryQueue,
    TwoFactorSetupAllowedGuard,
    ReauthService,
    ReauthRepository,
    RecentAuthGuard,
    PasskeyChallengeConnection,
    PasskeyRepository,
    PasskeyService,
    EmailLinkService,
    EmailLinkRepository,
    EmailVerificationService,
    EmailVerificationRepository,
    GithubClient,
    GithubOAuthConnection,
    GithubOAuthRepository,
    GoogleIdTokenVerifier,
    GoogleAccountRepository,
    GoogleSignInService,
    AppleIdentityTokenVerifier,
    AppleAuthClient,
    AppleAccountRepository,
    AppleSignInService,
    WebProvidersService,
    GithubOAuthService,
    { provide: APP_GUARD, useClass: AuthGuard },
  ],
  // The socket handshake checks the same access token as the REST guard (UL-184).
  exports: [
    AccessTokenVerifier,
    TwoFactorService,
    SessionIssuer,
    PasswordResetService,
    ReauthService,
  ],
})
export class AuthModule {}
