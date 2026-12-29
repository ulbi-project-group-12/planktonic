import { Body, Controller, Delete, HttpCode, Param, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse } from '@nestjs/swagger';
import {
  type ChecklistItem,
  type ChecklistItemParams,
  ChecklistItemParamsSchema,
  ChecklistItemSchema,
  type CreateChecklistItemRequest,
  CreateChecklistItemRequestSchema,
  HttpErrorResponse,
  type TaskKeyParams,
  TaskKeyParamsSchema,
  type UpdateChecklistItemRequest,
  UpdateChecklistItemRequestSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { ChecklistService } from './checklist.service.js';

const unauthorized = HttpErrorResponse.pick({ statusCode: true, code: true, message: true });

/** HTTP adapter of the task checklist (UL-281); the items themselves come with the task GET. */
@Controller('workspaces/:slug/projects/:key/tasks/:taskKey/checklist')
@ApiBearerAuth()
export class ChecklistController {
  constructor(private readonly checklistService: ChecklistService) {}

  @Post()
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Append an item to the checklist of a task',
    operationId: 'TaskChecklist_add',
  })
  @ApiZodResponse(201, 'Checklist item added', ChecklistItemSchema)
  @ApiZodResponse(
    400,
    'Invalid item text, clientRequestId or route params',
    ValidationErrorResponse,
  )
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  @ApiZodResponse(403, 'Task update forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project or task not found', HttpErrorResponse)
  @ApiZodResponse(
    409,
    'The checklist has reached its item limit, or clientRequestId was already used for another text',
    HttpErrorResponse,
  )
  addItem(
    @Param({ schema: TaskKeyParamsSchema }) { slug, key, taskKey }: TaskKeyParams,
    @Body({ schema: CreateChecklistItemRequestSchema }) body: CreateChecklistItemRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ChecklistItem> {
    return this.checklistService.addItem(slug, key, taskKey, body, user.id);
  }

  @Patch(':itemId')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Mark or unmark a checklist item',
    operationId: 'TaskChecklist_update',
  })
  @ApiZodResponse(200, 'The updated checklist item', ChecklistItemSchema)
  @ApiZodResponse(400, 'Invalid mark or route params', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  @ApiZodResponse(403, 'Task update forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project, task or checklist item not found', HttpErrorResponse)
  updateItem(
    @Param({ schema: ChecklistItemParamsSchema })
    { slug, key, taskKey, itemId }: ChecklistItemParams,
    @Body({ schema: UpdateChecklistItemRequestSchema }) { done }: UpdateChecklistItemRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ChecklistItem> {
    return this.checklistService.setDone(slug, key, taskKey, itemId, done, user.id);
  }

  @Delete(':itemId')
  @HttpCode(204)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Delete a checklist item',
    operationId: 'TaskChecklist_delete',
  })
  @ApiResponse({ status: 204, description: 'Checklist item deleted' })
  @ApiZodResponse(400, 'Invalid route params', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  @ApiZodResponse(403, 'Task update forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project, task or checklist item not found', HttpErrorResponse)
  deleteItem(
    @Param({ schema: ChecklistItemParamsSchema })
    { slug, key, taskKey, itemId }: ChecklistItemParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    return this.checklistService.deleteItem(slug, key, taskKey, itemId, user.id);
  }
}
