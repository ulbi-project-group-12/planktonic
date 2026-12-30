import { expect } from 'vitest';
import { AiRequest } from '@app/contracts';

/**
 * The body of an answered AI request, which must hold nothing the contract does not name. Parsing
 * alone drops an unknown key, so a text or a link of a closed source would go unnoticed (UL-399).
 */
export function exactAiRequest(body: unknown): AiRequest {
  const request = AiRequest.parse(body);
  expect(body).toStrictEqual(request);
  return request;
}
