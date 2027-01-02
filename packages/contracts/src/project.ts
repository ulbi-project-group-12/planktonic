import { z } from 'zod';
import { HttpErrorResponse, ValidationIssue } from './errors.js';
import { WorkspaceSlugParamsSchema } from './workspace.js';
import { BlockedMemberMarkSchema } from './workspace-member.js';

export const PROJECT_KEY_PATTERN = /^[A-Z][A-Z0-9]{1,9}$/;

export const ProjectKey = z
  .string()
  .regex(PROJECT_KEY_PATTERN, { error: 'Expected a project key like WEB' })
  .brand<'ProjectKey'>();

export type ProjectKey = z.infer<typeof ProjectKey>;

export const PROJECT_NAME_MAX_LENGTH = 80;
export const PROJECT_DESCRIPTION_MAX_LENGTH = 1_000;

const projectName = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_NAME_MAX_LENGTH)
  .refine((name) => !name.includes('\u0000'), {
    error: 'Name must not contain a null character',
    params: { code: 'validation.null_character' },
  });

const projectDescription = z
  .string()
  .trim()
  .max(PROJECT_DESCRIPTION_MAX_LENGTH)
  .refine((description) => !description.includes('\u0000'), {
    error: 'Description must not contain a null character',
    params: { code: 'validation.null_character' },
  });

export const CreateProjectRequestSchema = z.object({
  name: projectName,
  key: ProjectKey,
  description: projectDescription.default(''),
});

export type CreateProjectRequest = z.infer<typeof CreateProjectRequestSchema>;

/** How many values `expected` takes for one field. */
export const PROJECT_EXPECTED_VALUES_MAX = 10;

/** Compared with the stored text as they are, so neither trimmed nor limited like a new one. */
const expectedTexts = z.array(z.string()).min(1).max(PROJECT_EXPECTED_VALUES_MAX);

/**
 * Only the fields sent are changed (UL-1129). `expected` names, for a field that is sent, the stored
 * values the person agrees to replace: the one they have seen, and those of their own earlier saves
 * whose answer was lost, as the client cannot tell which of these is stored. When the field holds
 * neither one of them nor already the new value, nothing is saved and the answer is a `409`. A field
 * without `expected` is replaced whatever it holds, as older clients do.
 */
export const UpdateProjectRequestSchema = z
  .strictObject({
    name: projectName.optional(),
    description: projectDescription.optional(),
    expected: z
      .strictObject({ name: expectedTexts.optional(), description: expectedTexts.optional() })
      .optional(),
  })
  .refine(({ name, description }) => name !== undefined || description !== undefined, {
    error: 'At least one field must be provided',
  })
  .refine(({ name, expected }) => name !== undefined || expected?.name === undefined, {
    path: ['expected', 'name'],
    error: 'Only for a field that is sent',
  })
  .refine(
    ({ description, expected }) => description !== undefined || expected?.description === undefined,
    { path: ['expected', 'description'], error: 'Only for a field that is sent' },
  );

export type UpdateProjectRequest = z.infer<typeof UpdateProjectRequestSchema>;

export const ProjectResponseSchema = z.object({
  id: z.uuidv7(),
  name: z.string(),
  key: ProjectKey,
  description: z.string(),
  /** Whether the caller may create a channel in the project (a project member, ADR-0002). */
  canCreateChannel: z.boolean(),
});

export type ProjectResponse = z.infer<typeof ProjectResponseSchema>;

export const ProjectRoleSchema = z.enum(['ADMIN', 'MEMBER']);

const ProjectMemberCandidateSchema = z.object({
  userId: z.uuidv7(),
  name: z.string(),
  avatarUrl: z.url().nullable(),
});

export const ProjectMemberSchema = ProjectMemberCandidateSchema.extend({
  role: ProjectRoleSchema,
});

export type ProjectMember = z.infer<typeof ProjectMemberSchema>;

export const ListProjectMemberCandidatesResponseSchema = z.array(ProjectMemberCandidateSchema);

export type ListProjectMemberCandidatesResponse = z.infer<
  typeof ListProjectMemberCandidatesResponseSchema
>;

export const ListProjectMembersResponseSchema = z.array(
  ProjectMemberSchema.extend({ blocked: BlockedMemberMarkSchema }),
);

export type ListProjectMembersResponse = z.infer<typeof ListProjectMembersResponseSchema>;

export const AddProjectMemberRequestSchema = z.object({
  userId: z.uuidv7(),
});

export type AddProjectMemberRequest = z.infer<typeof AddProjectMemberRequestSchema>;

export const AddProjectMemberResponseSchema = ProjectMemberSchema;

export const ChangeProjectMemberRoleRequestSchema = z.strictObject({
  role: ProjectRoleSchema,
});

export type ChangeProjectMemberRoleRequest = z.infer<typeof ChangeProjectMemberRoleRequestSchema>;

export type AddProjectMemberResponse = z.infer<typeof AddProjectMemberResponseSchema>;

export const ProjectDetailsResponseSchema = ProjectResponseSchema.extend({
  canEditProject: z.boolean(),
  memberRole: ProjectRoleSchema.nullable(),
  canManageMembers: z.boolean(),
  canReadTasks: z.boolean(),
  canLeaveProject: z.boolean(),
});

export type ProjectDetailsResponse = z.infer<typeof ProjectDetailsResponseSchema>;

export const ListProjectsResponseSchema = z.array(ProjectResponseSchema);

export type ListProjectsResponse = z.infer<typeof ListProjectsResponseSchema>;

export const ProjectKeyParamsSchema = WorkspaceSlugParamsSchema.extend({ key: ProjectKey });

export type ProjectKeyParams = z.infer<typeof ProjectKeyParamsSchema>;

export const ProjectMemberParamsSchema = ProjectKeyParamsSchema.extend({
  userId: z.uuidv7(),
});

export type ProjectMemberParams = z.infer<typeof ProjectMemberParamsSchema>;

export const ProjectKeyConflictResponseSchema = HttpErrorResponse.extend({
  statusCode: z.literal(409),
  code: z.literal('project.key_taken'),
  issues: z.array(ValidationIssue.extend({ path: z.literal('key') })).min(1),
});

export type ProjectKeyConflictResponse = z.infer<typeof ProjectKeyConflictResponseSchema>;

/**
 * `409` of the project PATCH when a field holds a value the request did not expect: the error
 * envelope plus the project as it is stored, like the one of a task (UL-1129). Nothing was saved.
 */
export const ProjectVersionConflictResponseSchema = HttpErrorResponse.extend({
  statusCode: z.literal(409),
  code: z.literal('project.version_conflict'),
  project: ProjectResponseSchema,
});

export type ProjectVersionConflictResponse = z.infer<typeof ProjectVersionConflictResponseSchema>;
