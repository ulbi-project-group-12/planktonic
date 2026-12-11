import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { apiError } from '../errors/api-error.js';
import { SettingsService } from './settings.service.js';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Paths that keep working in maintenance mode: signing in and out (an admin has to reach the
 * admin to switch the mode off) and the admin itself. Everything else that writes answers 503.
 */
const OPEN_PREFIXES = ['/api/auth/', '/api/admin/'];

interface MaintenanceRequest {
  method?: string;
  originalUrl?: string;
}

/**
 * Maintenance mode (UL-545, category H): while `maintenance.enabled` is on, every write outside
 * sign-in and the admin answers 503 `service.maintenance`; reads keep working. The worker side
 * pauses the queues (WorkerMaintenance). Runs first among the global guards, before auth: it
 * needs no user, and a write refused anyway should not cost a token check.
 */
@Injectable()
export class MaintenanceGuard implements CanActivate {
  constructor(private readonly settings: SettingsService) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return true;
    if (!this.settings.get('maintenance.enabled')) return true;
    const { method = 'GET', originalUrl = '/' } = context
      .switchToHttp()
      .getRequest<MaintenanceRequest>();
    if (READ_METHODS.has(method.toUpperCase())) return true;
    if (OPEN_PREFIXES.some((prefix) => originalUrl.startsWith(prefix))) return true;
    throw apiError(503, 'service.maintenance');
  }
}
