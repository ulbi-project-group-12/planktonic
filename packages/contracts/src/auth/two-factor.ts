import { z } from 'zod';
import { PASSWORD_MAX_LENGTH } from './register.js';

/** Either a 6-digit authenticator code or one recovery code, shown as XXXX-XXXX. */
export const TwoFactorCodeSchema = z
  .string()
  .trim()
  .regex(/^(\d{6}|[A-Za-z2-9]{4}-[A-Za-z2-9]{4})$/)
  .meta({
    description: 'A 6-digit authenticator code or a recovery code in the XXXX-XXXX form.',
    example: '123456',
  });

/** Backup codes use an alphabet without 0, O, 1 and I, grouped for typing. */
export const BackupCodeSchema = z.string().regex(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);

export const TwoFactorStatusResponseSchema = z.object({
  enabled: z.boolean(),
  recoveryCodesRemaining: z.number().int().min(0),
});

export type TwoFactorStatusResponse = z.infer<typeof TwoFactorStatusResponseSchema>;

export const TwoFactorSetupStartResponseSchema = z.object({
  secret: z.string().min(16),
  otpauthUrl: z.string().min(1),
});

export type TwoFactorSetupStartResponse = z.infer<typeof TwoFactorSetupStartResponseSchema>;

export const TwoFactorSetupConfirmRequestSchema = z.object({
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/),
});

export type TwoFactorSetupConfirmRequest = z.infer<typeof TwoFactorSetupConfirmRequestSchema>;

export const TwoFactorSetupConfirmResponseSchema = z.object({
  recoveryCodes: z.array(BackupCodeSchema).length(10),
});

export type TwoFactorSetupConfirmResponse = z.infer<typeof TwoFactorSetupConfirmResponseSchema>;

export const TwoFactorDisableRequestSchema = z.object({
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
  code: TwoFactorCodeSchema,
});

export type TwoFactorDisableRequest = z.infer<typeof TwoFactorDisableRequestSchema>;

export const TwoFactorRecoveryCodesRequestSchema = TwoFactorDisableRequestSchema;

export type TwoFactorRecoveryCodesRequest = z.infer<typeof TwoFactorRecoveryCodesRequestSchema>;

export const TwoFactorRecoveryCodesResponseSchema = TwoFactorSetupConfirmResponseSchema;

export type TwoFactorRecoveryCodesResponse = z.infer<typeof TwoFactorRecoveryCodesResponseSchema>;

export const TwoFactorLoginRequestSchema = z.object({
  ticket: z.string().min(32).max(128),
  code: TwoFactorCodeSchema,
});

export type TwoFactorLoginRequest = z.infer<typeof TwoFactorLoginRequestSchema>;

/** 429 of the authenticated setup/management routes after repeated wrong factor or password attempts. */
export const TwoFactorRateLimitResponseSchema = z.object({
  statusCode: z.literal(429),
  code: z.literal('auth.too_many_two_factor_attempts'),
  message: z.string(),
  error: z.string(),
  retryAfterSeconds: z.number().int().positive(),
});

export type TwoFactorRateLimitResponse = z.infer<typeof TwoFactorRateLimitResponseSchema>;

/** 401 body of password or email-link sign-in when the first factor is right but the second is due. */
export const LoginTwoFactorRequiredResponseSchema = z.object({
  statusCode: z.literal(401),
  code: z.literal('auth.two_factor_required'),
  message: z.literal('Two-factor authentication required'),
  error: z.literal('Unauthorized'),
  twoFactorTicket: z.string().min(32),
  next: z.string().optional(),
});

export type LoginTwoFactorRequiredResponse = z.infer<typeof LoginTwoFactorRequiredResponseSchema>;
