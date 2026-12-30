import { Body, Controller, Delete, HttpCode, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiNoContentResponse, ApiOperation } from '@nestjs/swagger';
import {
  HttpErrorResponse,
  type PushDevice,
  type PushDeviceParams,
  PushDeviceNotFoundResponseSchema,
  PushDeviceParamsSchema,
  PushDeviceSchema,
  type RegisterPushDeviceRequest,
  RegisterPushDeviceRequestSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentSessionId } from '../auth/decorators/current-session-id.decorator.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { PushDevicesService } from './push-devices.service.js';

const unauthorizedSchema = HttpErrorResponse.pick({
  statusCode: true,
  code: true,
  message: true,
});

/** HTTP adapter only: validation here, rules in PushDevicesService and PushDevicesRepository. */
@Controller('me/push-devices')
@ApiBearerAuth()
export class PushDevicesController {
  constructor(private readonly pushDevices: PushDevicesService) {}

  @Post()
  @HttpCode(200)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Register this device for push notifications',
    description:
      'Send after every sign-in, on launch and whenever APNs or FCM issues a new token. ' +
      'Repeating it is safe: it only refreshes `lastSeenAt`. Only a native session of the same ' +
      'platform may register. The device belongs to the current session and is removed when ' +
      'the session ends (sign-out or revoke). A token that a newer live sign-in has registered ' +
      'stays with it, and the older session gets 403.',
    operationId: 'PushDevices_register',
  })
  @ApiZodResponse(200, 'Device registered', PushDeviceSchema)
  @ApiZodResponse(400, 'Invalid platform, token or app version', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorizedSchema)
  @ApiZodResponse(
    403,
    'Not a live session of this app (a web session, the other platform, or just ended), or a newer sign-in holds the token',
    HttpErrorResponse,
  )
  register(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Body({ schema: RegisterPushDeviceRequestSchema }) body: RegisterPushDeviceRequest,
  ): Promise<PushDevice> {
    return this.pushDevices.register(user.id, sessionId, body);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Stop push notifications to a device',
    description: 'For when the user turns notifications off in the app without signing out.',
    operationId: 'PushDevices_remove',
  })
  @ApiNoContentResponse({ description: 'Device removed' })
  @ApiZodResponse(400, 'Invalid device id', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorizedSchema)
  @ApiZodResponse(404, 'Device not found', PushDeviceNotFoundResponseSchema)
  remove(
    @CurrentUser() user: AuthenticatedUser,
    @Param({ schema: PushDeviceParamsSchema }) { id }: PushDeviceParams,
  ): Promise<void> {
    return this.pushDevices.remove(user.id, id);
  }
}
