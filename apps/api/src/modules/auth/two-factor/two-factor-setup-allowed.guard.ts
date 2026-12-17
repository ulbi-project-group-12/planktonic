import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { AuthRequest } from '../auth.request.js';
import { TwoFactorService } from './two-factor.service.js';

/**
 * Runs before the re-authentication guard on the setup start (UL-484): an account that cannot
 * start setup at all (2FA already on, no password) gets that 409 at once, not a "confirm it is
 * you" step that would end in the same 409.
 */
@Injectable()
export class TwoFactorSetupAllowedGuard implements CanActivate {
  constructor(private readonly twoFactor: TwoFactorService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const { user } = context.switchToHttp().getRequest<AuthRequest>();
    if (!user) throw new UnauthorizedException();
    await this.twoFactor.assertSetupAllowed(user.id);
    return true;
  }
}
