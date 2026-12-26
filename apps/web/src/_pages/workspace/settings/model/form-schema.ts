import { WORKSPACE_NAME_MAX_LENGTH } from '@app/contracts';
import { z } from 'zod';

/** A key of `workspace.settings.validation`, translated when shown. */
type ValidationKey = 'nameRequired' | 'nameTooLong';

/**
 * Rename-workspace form values (UL-747). Limits come from `UpdateWorkspaceRequestSchema` in the
 * contract; the contract schema itself is not used as the resolver because its messages are
 * English and the form is localised (same reason as the create form).
 */
export const workspaceRenameFormSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, { error: 'nameRequired' satisfies ValidationKey })
    .max(WORKSPACE_NAME_MAX_LENGTH, { error: 'nameTooLong' satisfies ValidationKey }),
});

export type WorkspaceRenameFormValues = z.infer<typeof workspaceRenameFormSchema>;
