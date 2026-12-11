import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { ExternalAccountRepository } from '../github/github.repository.js';

export const GOOGLE_PROVIDER = 'google';

/** Google's links (UL-526), on the shared external-account rules. */
@Injectable()
export class GoogleAccountRepository extends ExternalAccountRepository {
  constructor(prisma: PrismaService) {
    super(prisma, GOOGLE_PROVIDER);
  }
}
