import { type CanActivate, type ExecutionContext, HttpException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { type AppUpdateRequiredResponse, compareAppVersions } from '@app/contracts';
import { ANY_APP_VERSION_KEY } from '../../core/client/any-app-version.decorator.js';
import {
  appVersion,
  clientPlatform,
  type RequestHeaders,
} from '../../core/client/client-platform.js';
import { errorBody } from '../../core/errors/api-error.js';
import { MobileConfigService } from './mobile-config.service.js';

/**
 * Global guard (UL-493): a native app below its platform's minimum version gets 426
 * `app.update_required` on every route but the `@AnyAppVersion()` ones. A request without
 * `X-Client` (the web) passes untouched. It runs before the auth guard (MobileModule is imported
 * ahead of AuthModule), so an outdated app is told to update rather than to sign in again.
 *
 * RFC 9110 §15.5.22 says a 426 MUST carry an `Upgrade` header naming the protocol to switch to.
 * There is no protocol to name here, the app has to be updated, so the header is left out on
 * purpose and clients go by `code` (docs/api-openapi.md, UL-493).
 */
@Injectable()
export class AppVersionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly mobileConfig: MobileConfigService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return true;
    const anyVersion = this.reflector.getAllAndOverride<boolean>(ANY_APP_VERSION_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (anyVersion) return true;

    const { headers } = context.switchToHttp().getRequest<{ headers: RequestHeaders }>();
    const platform = clientPlatform(headers);
    if (!platform) return true;

    const version = appVersion(headers);
    const { minVersion, storeUrl } = this.mobileConfig.platform(platform);
    if (compareAppVersions(version, minVersion) >= 0) return true;

    const body: AppUpdateRequiredResponse = {
      ...errorBody(426, 'app.update_required', { params: { minVersion } }),
      statusCode: 426,
      code: 'app.update_required',
      platform,
      minVersion,
      storeUrl,
    };
    throw new HttpException(body, 426);
  }
}
