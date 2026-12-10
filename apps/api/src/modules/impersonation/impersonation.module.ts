import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { AccessModule } from '../../core/access/access.module.js';
import { MailModule } from '../../core/mail/mail.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { AdminImpersonationsController } from './admin-impersonations.controller.js';
import { ImpersonationController } from './impersonation.controller.js';
import { ImpersonationReaper } from './impersonation.reaper.js';
import { ImpersonationRepository } from './impersonation.repository.js';
import { ImpersonationRequestInterceptor } from './impersonation-request.interceptor.js';
import { ImpersonationService } from './impersonation.service.js';

/** Support sign-in as a user (UL-550, ADR-0007 §7). */
@Module({
  imports: [AccessModule, AuthModule, MailModule],
  controllers: [AdminImpersonationsController, ImpersonationController],
  providers: [
    ImpersonationRepository,
    ImpersonationService,
    ImpersonationReaper,
    { provide: APP_INTERCEPTOR, useClass: ImpersonationRequestInterceptor },
  ],
})
export class ImpersonationModule {}
