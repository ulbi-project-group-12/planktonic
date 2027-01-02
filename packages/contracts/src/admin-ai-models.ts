import { z } from 'zod';
import { AdminUserActionRequestSchema } from './admin-users.js';
import { HttpErrorResponse } from './errors.js';

/** The models of the shared AI provider, as a platform admin sees and orders them (UL-951). */

/** More models than the chain could ever hold: a bound for the body, not a rule. */
export const ADMIN_AI_MODELS_ORDER_MAX = 200;

const reason = AdminUserActionRequestSchema.shape.reason.meta({
  description: 'Why; required, kept in the journal.',
});

/** Why the catalog sync holds a model or switched it off. */
export const AiModelDisabledReason = z.enum(['missing', 'expiring', 'paid']);

export type AiModelDisabledReason = z.infer<typeof AiModelDisabledReason>;

export const AdminAiModelBreakerSchema = z.object({
  state: z.enum(['closed', 'open', 'half_open', 'unknown']).meta({
    description:
      '`open`: requests skip the model. `half_open`: the next request tries it. `unknown`: Redis did not answer.',
  }),
  cause: z.enum(['manual', 'failures', 'upstream', 'unknown_model']).nullable().meta({
    description:
      'Why it is open, else null. `manual`: an admin opened it. `upstream`: a 429 of its upstream. `unknown_model`: the provider does not know it.',
  }),
  leftMs: z
    .number()
    .int()
    .nonnegative()
    .nullable()
    .meta({ description: 'How much longer it stays open; null when it is not.' }),
});

export type AdminAiModelBreaker = z.infer<typeof AdminAiModelBreakerSchema>;

export const AdminAiModelSchema = z.object({
  id: z.uuid(),
  modelId: z.string().meta({ description: 'The id the provider knows it by.' }),
  displayName: z.string(),
  contextLength: z.number().int().meta({ description: 'Tokens.' }),
  maxCompletionTokens: z.number().int().nullable(),
  isFree: z.boolean(),
  supportsStructuredOutputs: z.boolean(),
  enabled: z.boolean(),
  place: z.number().int().positive().nullable().meta({
    description:
      'Its place among the models that requests may use, from 1; null when it is off or `blockedBy` holds it back.',
  }),
  blockedBy: z.enum(['paid', 'no_structured_outputs']).nullable().meta({
    description: 'Why requests never use it, and why it cannot be switched on.',
  }),
  disabledReason: AiModelDisabledReason.nullable().meta({
    description: 'Why the catalog sync switched it off; null for an admin’s choice.',
  }),
  expirationDate: z.iso.datetime().nullable(),
  missingFromCatalogSince: z.iso.datetime().nullable(),
  catalogSyncedAt: z.iso
    .datetime()
    .meta({ description: 'When the last catalog that lists it was requested.' }),
  breaker: AdminAiModelBreakerSchema,
});

export type AdminAiModel = z.infer<typeof AdminAiModelSchema>;

/** The models switched on come first, in the order of the chain. */
export const AdminAiModelsResponseSchema = z.object({ models: z.array(AdminAiModelSchema) });

export type AdminAiModelsResponse = z.infer<typeof AdminAiModelsResponseSchema>;

export const AdminAiModelParamsSchema = z.object({ id: z.uuid() });

export type AdminAiModelParams = z.infer<typeof AdminAiModelParamsSchema>;

/** Body of `PATCH /api/admin/ai/models/:id`. */
export const UpdateAdminAiModelRequestSchema = z.object({
  enabled: z.boolean(),
  expected: AdminAiModelSchema.pick({ enabled: true, disabledReason: true }).meta({
    description: 'What the list showed. When it is no longer so, the answer is 409.',
  }),
  reason,
});

export type UpdateAdminAiModelRequest = z.infer<typeof UpdateAdminAiModelRequestSchema>;

const order = z.array(z.uuid()).min(1).max(ADMIN_AI_MODELS_ORDER_MAX);

/** Body of `PUT /api/admin/ai/models/order`. */
export const ReorderAdminAiModelsRequestSchema = z
  .object({
    ids: order.meta({ description: 'Every model that is switched on, first to last.' }),
    expectedIds: order.meta({
      description: 'The same models in the order of the list. When it is another by now, 409.',
    }),
    reason,
  })
  .refine(({ ids }) => new Set(ids).size === ids.length, {
    path: ['ids'],
    error: 'A model is named twice',
  })
  .refine(
    ({ ids, expectedIds }) =>
      ids.length === expectedIds.length && ids.every((id) => expectedIds.includes(id)),
    { path: ['ids'], error: 'Expected the models of expectedIds in another order' },
  );

export type ReorderAdminAiModelsRequest = z.infer<typeof ReorderAdminAiModelsRequestSchema>;

/** Body of `POST /api/admin/ai/models/:id/breaker`. */
export const SetAdminAiModelBreakerRequestSchema = z.object({
  state: z.enum(['open', 'closed']).meta({
    description:
      '`open`: no request uses the model for 15 minutes. `closed`: requests use it again at once.',
  }),
  expectedManual: z.boolean().meta({
    description:
      'Whether the list showed it as opened by an admin (`cause: manual`). When that has changed, 409.',
  }),
  reason,
});

export type SetAdminAiModelBreakerRequest = z.infer<typeof SetAdminAiModelBreakerRequestSchema>;

/**
 * `409` of every change above, with the list as it is now; nothing was changed. `request.conflict`:
 * the list is not what the request expected. `admin.ai_model_unusable`: see `blockedBy`.
 */
export const AdminAiModelsConflictResponseSchema = HttpErrorResponse.extend({
  statusCode: z.literal(409),
  code: z.enum(['request.conflict', 'admin.ai_model_unusable']),
  models: z.array(AdminAiModelSchema),
});

export type AdminAiModelsConflictResponse = z.infer<typeof AdminAiModelsConflictResponseSchema>;

/** Body of `POST /api/admin/ai/models/catalog/refresh`. */
export const RefreshAiCatalogRequestSchema = z.object({ reason });

export type RefreshAiCatalogRequest = z.infer<typeof RefreshAiCatalogRequestSchema>;

export const RefreshAiCatalogResponseSchema = z.object({
  queued: z.boolean().meta({
    description: 'false: a refresh asked for earlier is still waiting or running.',
  }),
});

export type RefreshAiCatalogResponse = z.infer<typeof RefreshAiCatalogResponseSchema>;
