import {
  type UpdateWorkspaceAiSettingsRequest,
  UpdateWorkspaceAiSettingsRequestSchema,
  type WorkspaceAiProvider,
} from '@app/contracts';

export const DEFAULT_BASE_URL = 'https://api.openai.com/v1';

/** The fields of the form, as typed. The key is not among them: it stays in its input alone. */
export interface AiSettingsValues {
  baseUrl: string;
  chatModel: string;
  enabled: boolean;
  dailyTokenBudget: string;
  rpmLimit: string;
}

export type AiSettingsField = Exclude<keyof AiSettingsValues, 'enabled'> | 'apiKey';

export type FieldProblem = 'required' | 'invalid';

/** What was typed over the stored settings. */
export interface AiSettingsDraft {
  /** The `version` the edit began on; `undefined` after a conflict: the one stored now. */
  base: string | null | undefined;
  edits: Partial<AiSettingsValues>;
}

export function storedValues(own: WorkspaceAiProvider | null): AiSettingsValues {
  return {
    baseUrl: own?.baseUrl ?? DEFAULT_BASE_URL,
    chatModel: own?.chatModel ?? '',
    enabled: own?.enabled ?? false,
    dailyTokenBudget: own?.dailyTokenBudget?.toString() ?? '',
    rpmLimit: own?.rpmLimit?.toString() ?? '',
  };
}

/** The edits that differ from what is stored. */
export function changedEdits(
  edits: Partial<AiSettingsValues>,
  stored: AiSettingsValues,
): Partial<AiSettingsValues> {
  return Object.fromEntries(
    Object.entries(edits).filter(
      ([field, value]) => stored[field as keyof AiSettingsValues] !== value,
    ),
  );
}

function wholeNumber(text: string): number | null {
  const typed = text.trim();
  if (typed === '') return null;
  return /^\d+$/.test(typed) ? Number(typed) : Number.NaN;
}

/** The body of the save, or what is wrong with each field. An empty key is not sent. */
export function toRequest(
  values: AiSettingsValues,
  apiKey: string,
  base: string | null,
):
  | { body: UpdateWorkspaceAiSettingsRequest }
  | { problems: Partial<Record<AiSettingsField, FieldProblem>> } {
  const typedKey = apiKey.trim();
  const parsed = UpdateWorkspaceAiSettingsRequestSchema.safeParse({
    baseUrl: values.baseUrl,
    chatModel: values.chatModel,
    ...(typedKey === '' ? {} : { apiKey: typedKey }),
    enabled: values.enabled,
    dailyTokenBudget: wholeNumber(values.dailyTokenBudget),
    rpmLimit: wholeNumber(values.rpmLimit),
    base,
  });
  // The first save needs the key: nothing is stored that could be kept.
  const isKeyMissing = base === null && typedKey === '';
  if (parsed.success && !isKeyMissing) return { body: parsed.data };
  const problems: Partial<Record<AiSettingsField, FieldProblem>> = {};
  for (const issue of parsed.success ? [] : parsed.error.issues) {
    const field = issue.path[0] as AiSettingsField;
    const typed = field === 'apiKey' ? typedKey : values[field];
    problems[field] = typed.trim() === '' ? 'required' : 'invalid';
  }
  if (isKeyMissing) problems.apiKey = 'required';
  return { problems };
}
