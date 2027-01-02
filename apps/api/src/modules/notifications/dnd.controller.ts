import { Body, Controller, Delete, Get, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  type DndStatusResponse,
  DndStatusResponseSchema,
  HttpErrorResponse,
  type SetDndRequest,
  SetDndRequestSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { DndService } from './dnd.service.js';

const unauthorized = HttpErrorResponse.pick({ statusCode: true, code: true, message: true });

/** "Do not disturb" of the current user (UL-351). */
@Controller('users/me/dnd')
@ApiBearerAuth()
export class DndController {
  constructor(private readonly dnd: DndService) {}

  @Get()
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Read "do not disturb" of the current user', operationId: 'Dnd_get' })
  @ApiZodResponse(200, 'When "do not disturb" ends, or null', DndStatusResponseSchema)
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  get(@CurrentUser() user: AuthenticatedUser): Promise<DndStatusResponse> {
    return this.dnd.get(user.id);
  }

  @Put()
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Switch "do not disturb" on for a period',
    description:
      'Telegram waits until the period ends and push about new messages is not sent; the in-app ' +
      'notification center fills as usual. "morning" is the next 09:00 in the user time zone. A new period replaces the ' +
      'current one.',
    operationId: 'Dnd_set',
  })
  @ApiZodResponse(200, 'When "do not disturb" ends', DndStatusResponseSchema)
  @ApiZodResponse(400, 'Invalid period', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  set(
    @Body({ schema: SetDndRequestSchema }) body: SetDndRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<DndStatusResponse> {
    return this.dnd.set(user.id, user.tz, body);
  }

  @Delete()
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Switch "do not disturb" off', operationId: 'Dnd_clear' })
  @ApiZodResponse(200, '"Do not disturb" is off', DndStatusResponseSchema)
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  clear(@CurrentUser() user: AuthenticatedUser): Promise<DndStatusResponse> {
    return this.dnd.clear(user.id);
  }
}
