// The provider's `GET /models` answer
// (https://openrouter.ai/docs/api/api-reference/models/get-models). It is outside input: only the
// fields the sync uses are read, each with a bound, and unknown fields are ignored.
import { z } from 'zod';

/** The largest value of a Postgres `integer`. */
const MAX_INT = 2_147_483_647;
const tokens = z.number().int().positive().max(MAX_INT);
/** Decimal USD per token, sent as a string; "-1" means the price is not fixed. */
const price = z.string().regex(/^-?\d+(\.\d+)?(e[+-]?\d+)?$/i);

const listSchema = z.object({
  data: z.array(z.unknown()).min(1),
  total_count: z.number().int().nullish(),
  links: z.object({ next: z.string().nullish() }).nullish(),
});

const itemSchema = z.object({
  // Printable ASCII: Postgres refuses NUL, and an id must compare equal after a round trip.
  id: z
    .string()
    .max(256)
    .regex(/^[\x21-\x7e]+$/),
  name: z
    .string()
    .min(1)
    .max(300)
    .regex(/^\P{Cc}+$/u),
  context_length: tokens.nullish(),
  pricing: z.object({ prompt: price, completion: price }),
  supported_parameters: z.array(z.string().regex(/^\w{1,64}$/)).max(200),
  top_provider: z
    .object({ context_length: tokens.nullish(), max_completion_tokens: tokens.nullish() })
    .nullish(),
  // Documented as a date; a full timestamp would also be clear. A date is its midnight in UTC.
  // An absurd year makes the item unreadable: Postgres refuses the year 0, which would fail the
  // whole run.
  expiration_date: z
    .union([z.iso.date(), z.iso.datetime({ offset: true })])
    .refine((value) => /^20\d\d-/.test(value))
    .nullish(),
});

const idSchema = z.object({ id: z.string().min(1) });

export interface CatalogModel {
  modelId: string;
  displayName: string;
  contextLength: number;
  maxCompletionTokens: number | null;
  isFree: boolean;
  supportedParameters: string[];
  supportsStructuredOutputs: boolean;
  expirationDate: Date | null;
}

export interface Catalog {
  /** The readable models, one per id. */
  models: CatalogModel[];
  /** Every id the answer names, those of unreadable items too: such a model is not missing. */
  ids: Set<string>;
  /** Items left out: unreadable, or a second one with the same id. */
  skippedItems: number;
  /** Some item had no readable id, so nobody can tell which model is missing. */
  hasUnidentifiedItems: boolean;
}

/** The answer as a whole cannot be trusted. Never carries any part of the answer. */
export class CatalogAnswerError extends Error {
  constructor(problem: string) {
    super(`The model catalog was not used: ${problem}`);
    this.name = 'CatalogAnswerError';
  }
}

/** Zero by its digits: `Number` rounds a tiny price such as `1e-999` to 0. */
const isZero = (value: string): boolean => /^-?0+(\.0+)?(e|$)/i.test(value);

/** Free is both: the `:free` variant and a zero price. Anything else costs money. */
function isFree(item: z.output<typeof itemSchema>): boolean {
  return (
    item.id.endsWith(':free') && isZero(item.pricing.prompt) && isZero(item.pricing.completion)
  );
}

function readItem(raw: unknown): CatalogModel | null {
  const parsed = itemSchema.safeParse(raw);
  if (!parsed.success) return null;
  const item = parsed.data;
  const contextLength = item.context_length ?? item.top_provider?.context_length;
  if (contextLength === null || contextLength === undefined) return null;
  return {
    modelId: item.id,
    displayName: item.name,
    contextLength,
    maxCompletionTokens: item.top_provider?.max_completion_tokens ?? null,
    isFree: isFree(item),
    supportedParameters: item.supported_parameters,
    supportsStructuredOutputs: item.supported_parameters.includes('structured_outputs'),
    expirationDate: item.expiration_date ? new Date(item.expiration_date) : null,
  };
}

/**
 * Reads the parsed JSON body. Throws CatalogAnswerError when the list as a whole is unusable: the
 * wrong shape, empty, only a part of the catalog, or without one readable model (another kind of
 * provider). One bad item is only skipped.
 */
export function readCatalog(body: unknown): Catalog {
  const list = listSchema.safeParse(body);
  if (!list.success) throw new CatalogAnswerError('it is not a list of models, or it is empty');
  const { data, total_count: total, links } = list.data;

  const models = new Map<string, CatalogModel>();
  const ids = new Set<string>();
  let unidentified = 0;
  for (const raw of data) {
    // The id first: an item that is otherwise unreadable still proves its model is there.
    const identified = idSchema.safeParse(raw);
    if (identified.success) ids.add(identified.data.id);
    else unidentified += 1;
    const model = readItem(raw);
    if (model && !models.has(model.modelId)) models.set(model.modelId, model);
  }
  // Distinct models: a repeated item does not make up for one that is absent.
  if (links?.next || (total ?? 0) > ids.size + unidentified) {
    throw new CatalogAnswerError('it holds only a part of the list');
  }
  if (models.size === 0) throw new CatalogAnswerError('no model in it is readable');
  return {
    models: [...models.values()],
    ids,
    skippedItems: data.length - models.size,
    hasUnidentifiedItems: unidentified > 0,
  };
}
