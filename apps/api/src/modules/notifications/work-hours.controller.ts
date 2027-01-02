import { Body, Controller, Get, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  HttpErrorResponse,
  ValidationErrorResponse,
  type WorkHoursRequest,
  WorkHoursRequestSchema,
  type WorkHoursResponse,
  WorkHoursResponseSchema,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { WorkHoursService } from './work-hours.service.js';

const unauthorized = HttpErrorResponse.pick({ statusCode: true, code: true, message: true });

/** Working hours of the current user (UL-352), wall time in the profile's zone. */
@Controller('users/me/work-hours')
@ApiBearerAuth()
export class WorkHoursController {
  constructor(private readonly workHours: WorkHoursService) {}

  @Get()
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Read the working hours of the current user',
    operationId: 'WorkHours_get',
  })
  @ApiZodResponse(200, 'Working hours, or null when not set', WorkHoursResponseSchema)
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  get(@CurrentUser() user: AuthenticatedUser): Promise<WorkHoursResponse> {
    return this.workHours.get(user.id);
  }

  @Put()
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Set or clear the working hours of the current user',
    description:
      'Times are wall-clock times in the user time zone. Outside them Telegram waits and ' +
      'push about new messages is not sent; the in-app notification center fills as usual. null clears them ("always allowed").',
    operationId: 'WorkHours_set',
  })
  @ApiZodResponse(200, 'Stored working hours', WorkHoursResponseSchema)
  @ApiZodResponse(400, 'Invalid working hours', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  set(
    @Body({ schema: WorkHoursRequestSchema }) body: WorkHoursRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<WorkHoursResponse> {
    return this.workHours.set(user.id, body);
  }
}
