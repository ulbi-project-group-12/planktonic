import {
  applyDecorators,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  type AdminAiModelParams,
  AdminAiModelParamsSchema,
  AdminAiModelsConflictResponseSchema,
  type AdminAiModelsResponse,
  AdminAiModelsResponseSchema,
  HttpErrorResponse,
  type RefreshAiCatalogRequest,
  RefreshAiCatalogRequestSchema,
  type RefreshAiCatalogResponse,
  RefreshAiCatalogResponseSchema,
  type ReorderAdminAiModelsRequest,
  ReorderAdminAiModelsRequestSchema,
  type SetAdminAiModelBreakerRequest,
  SetAdminAiModelBreakerRequestSchema,
  type UpdateAdminAiModelRequest,
  UpdateAdminAiModelRequestSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentSessionId } from '../auth/decorators/current-session-id.decorator.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { AdminAiModelsService } from './admin-ai-models.service.js';
import { type CallerRequest, callerOf } from './admin-caller.js';

const ApiAdminRefusals = (notFound = 'The caller is not a platform admin') =>
  applyDecorators(
    ApiZodResponse(
      401,
      'Authentication required',
      HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
    ),
    ApiZodResponse(
      403,
      'Two-factor authentication is not enabled or Admin Mode is not open',
      HttpErrorResponse,
    ),
    ApiZodResponse(404, notFound, HttpErrorResponse),
  );

const NO_MODEL = 'The caller is not a platform admin, or there is no such model';

/** The models of the shared AI provider (UL-951): in Admin Mode, each change with a reason. */
@Controller('admin/ai/models')
@ApiBearerAuth()
export class AdminAiModelsController {
  constructor(private readonly models: AdminAiModelsService) {}

  @Get()
  @RequireAccess({ kind: 'platform', permission: 'platform.settings.read' })
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'The models of the shared AI provider, their order and breakers',
    operationId: 'Admin_aiModels',
  })
  @ApiZodResponse(200, 'Those switched on first, in their order', AdminAiModelsResponseSchema)
  @ApiAdminRefusals()
  list(): Promise<AdminAiModelsResponse> {
    return this.models.list();
  }

  @Patch(':id')
  @RequireAccess({ kind: 'platform', permission: 'platform.settings.write' })
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Switch a model on or off (journaled)',
    description: 'A model that comes on is the last of the chain.',
    operationId: 'Admin_updateAiModel',
  })
  @ApiZodResponse(200, 'The models after the change', AdminAiModelsResponseSchema)
  @ApiZodResponse(400, 'Invalid request, or no reason', ValidationErrorResponse)
  @ApiAdminRefusals(NO_MODEL)
  @ApiZodResponse(
    409,
    'The model has changed since, or cannot be switched on; with the models as they are now',
    AdminAiModelsConflictResponseSchema,
  )
  update(
    @Param({ schema: AdminAiModelParamsSchema }) { id }: AdminAiModelParams,
    @Body({ schema: UpdateAdminAiModelRequestSchema }) body: UpdateAdminAiModelRequest,
    @CurrentUser() admin: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Req() request: CallerRequest,
  ): Promise<AdminAiModelsResponse> {
    return this.models.update(id, body, callerOf(admin, sessionId, request));
  }

  @Put('order')
  @RequireAccess({ kind: 'platform', permission: 'platform.settings.write' })
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Order the models that are switched on (journaled)',
    operationId: 'Admin_reorderAiModels',
  })
  @ApiZodResponse(200, 'The models after the change', AdminAiModelsResponseSchema)
  @ApiZodResponse(400, 'Invalid request, an unknown model, or no reason', ValidationErrorResponse)
  @ApiAdminRefusals()
  @ApiZodResponse(
    409,
    'The order or the switches have changed since; with the models as they are now',
    AdminAiModelsConflictResponseSchema,
  )
  reorder(
    @Body({ schema: ReorderAdminAiModelsRequestSchema }) body: ReorderAdminAiModelsRequest,
    @CurrentUser() admin: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Req() request: CallerRequest,
  ): Promise<AdminAiModelsResponse> {
    return this.models.reorder(body, callerOf(admin, sessionId, request));
  }

  @Post(':id/breaker')
  @HttpCode(HttpStatus.OK)
  @RequireAccess({ kind: 'platform', permission: 'platform.settings.write' })
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Keep requests off a model for 15 minutes, or let them use it again (journaled)',
    operationId: 'Admin_setAiModelBreaker',
  })
  @ApiZodResponse(200, 'The models after the change', AdminAiModelsResponseSchema)
  @ApiZodResponse(400, 'Invalid request, or no reason', ValidationErrorResponse)
  @ApiAdminRefusals(NO_MODEL)
  @ApiZodResponse(
    409,
    'Another admin has opened or closed it since; with the models as they are now',
    AdminAiModelsConflictResponseSchema,
  )
  @ApiZodResponse(
    503,
    'Redis did not answer (service.unavailable): read the list, then ask again',
    HttpErrorResponse,
  )
  setBreaker(
    @Param({ schema: AdminAiModelParamsSchema }) { id }: AdminAiModelParams,
    @Body({ schema: SetAdminAiModelBreakerRequestSchema }) body: SetAdminAiModelBreakerRequest,
    @CurrentUser() admin: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Req() request: CallerRequest,
  ): Promise<AdminAiModelsResponse> {
    return this.models.setBreaker(id, body, callerOf(admin, sessionId, request));
  }

  @Post('catalog/refresh')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequireAccess({ kind: 'platform', permission: 'platform.settings.write' })
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Have the worker read the provider’s catalog now (journaled)',
    description: '`catalogSyncedAt` of the models tells when it was done.',
    operationId: 'Admin_refreshAiCatalog',
  })
  @ApiZodResponse(202, 'Asked for', RefreshAiCatalogResponseSchema)
  @ApiZodResponse(400, 'No reason', ValidationErrorResponse)
  @ApiAdminRefusals()
  @ApiZodResponse(
    503,
    'The queue did not answer (service.unavailable): ask again, a repeat does no harm',
    HttpErrorResponse,
  )
  refreshCatalog(
    @Body({ schema: RefreshAiCatalogRequestSchema }) body: RefreshAiCatalogRequest,
    @CurrentUser() admin: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Req() request: CallerRequest,
  ): Promise<RefreshAiCatalogResponse> {
    return this.models.refreshCatalog(body, callerOf(admin, sessionId, request));
  }
}
