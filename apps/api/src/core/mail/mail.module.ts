import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { resolveMailTransport, type Env } from '../config/env.js';
import { DisabledMailTransport, LogMailTransport } from './log.transport.js';
import { MailService } from './mail.service.js';
import { MAIL_TRANSPORT, type MailTransport } from './mail.types.js';
import { ResendMailTransport } from './resend.transport.js';
import { SmtpMailTransport } from './smtp.transport.js';

/** Builds the transport from the validated env (env.ts has already refused a broken setup). */
export function createMailTransport(config: ConfigService<Env, true>): MailTransport {
  const env = {
    MAIL_TRANSPORT: config.get('MAIL_TRANSPORT', { infer: true }),
    RESEND_API_KEY: config.get('RESEND_API_KEY', { infer: true }),
    SMTP_URL: config.get('SMTP_URL', { infer: true }),
  };
  const from = config.get('MAIL_FROM', { infer: true }) ?? '';
  switch (resolveMailTransport(env)) {
    case 'resend':
      return new ResendMailTransport(env.RESEND_API_KEY ?? '', from);
    case 'smtp':
      return new SmtpMailTransport(env.SMTP_URL ?? '', from);
    case 'disabled':
      return new DisabledMailTransport();
    case 'log':
      return new LogMailTransport();
  }
}

@Module({
  imports: [ConfigModule],
  providers: [
    { provide: MAIL_TRANSPORT, inject: [ConfigService], useFactory: createMailTransport },
    MailService,
  ],
  exports: [MailService],
})
export class MailModule {}
