import { createStore, useStore } from 'zustand';

/**
 * The answer text as it arrives in `ai:delta` pieces, per request id. A preview only: the stored
 * result replaces it. It is kept out of the request's cache entry, where the next read of the
 * request would wipe it.
 */
interface AnswerPreview {
  pieces: readonly string[];
  /** The pieces joined. */
  text: string;
  /** A piece is missing: nothing is shown until the result, or until a run starts from piece 0. */
  broken: boolean;
}

export interface PreviewLimits {
  requests: number;
  pieces: number;
  characters: number;
}

/** For the question on screen. */
export const FOLLOWED_LIMITS: PreviewLimits = {
  requests: Infinity,
  pieces: Infinity,
  characters: 100_000,
};
/** For pieces that come before the answer to the `POST` has named their request. */
export const UNNAMED_LIMITS: PreviewLimits = { requests: 3, pieces: 50, characters: 20_000 };

const EMPTY: AnswerPreview = { pieces: [], text: '', broken: false };
const BROKEN: AnswerPreview = { ...EMPTY, broken: true };

type Previews = ReadonlyMap<string, AnswerPreview>;
const store = createStore<{ previews: Previews }>()(() => ({ previews: new Map() }));

function put(requestId: string, preview: AnswerPreview): void {
  store.setState(({ previews }) => ({ previews: new Map(previews).set(requestId, preview) }));
}

/**
 * The preview after one more piece. The api numbers the pieces from 0 again when it runs a request
 * once more (a retry after a provider error) and does not say which run a piece belongs to. So
 * piece 0 always starts the text anew, and another text under a known number breaks it. When piece 0
 * was only a late copy, the next piece leaves a gap: rather no text than one of two runs.
 */
function withPiece(preview: AnswerPreview, index: number, text: string): AnswerPreview {
  if (index === 0) return { pieces: [text], text, broken: false };
  if (preview.broken || preview.pieces[index] === text) return preview;
  if (index !== preview.pieces.length) return BROKEN;
  return { pieces: [...preview.pieces, text], text: preview.text + text, broken: false };
}

export function addAnswerPiece(
  requestId: string,
  { index, text }: { index: number; text: string },
  limits: PreviewLimits,
): void {
  const { previews } = store.getState();
  const current = previews.get(requestId);
  if (current === undefined && previews.size >= limits.requests) return;
  const next = withPiece(current ?? EMPTY, index, text);
  if (next === current) return;
  const tooLong = next.pieces.length > limits.pieces || next.text.length > limits.characters;
  put(requestId, tooLong ? BROKEN : next);
}

/** Pieces may be missed from here on: no text so far can be continued. */
export function breakAnswerPreviews(): void {
  store.setState(({ previews }) => ({
    previews: new Map([...previews.keys()].map((requestId) => [requestId, BROKEN])),
  }));
}

/** The request is back in the queue or starts again: its next run begins with piece 0. */
export function restartAnswerPreview(requestId: string): void {
  if (store.getState().previews.has(requestId)) put(requestId, EMPTY);
}

/** Drops every preview but that of `requestId`; `null` drops all. */
export function keepAnswerPreview(requestId: string | null): void {
  const { previews } = store.getState();
  const kept = requestId === null ? undefined : previews.get(requestId);
  if (previews.size === (kept ? 1 : 0)) return;
  store.setState({
    previews: new Map(requestId !== null && kept ? [[requestId, kept]] : []),
  });
}

/** The text to show, or `null` when there is none or a piece of it is missing. */
export function getAnswerPreview(requestId: string | null): string | null {
  return previewText(store.getState().previews, requestId);
}

function previewText(previews: Previews, requestId: string | null): string | null {
  const text = requestId === null ? undefined : previews.get(requestId)?.text;
  return text === undefined || text === '' ? null : text;
}

export function useAnswerPreview(requestId: string | null): string | null {
  return useStore(store, ({ previews }) => previewText(previews, requestId));
}
