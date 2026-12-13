import { Injectable } from '@nestjs/common';
import type { AiRequest, CreateAiRequest } from '@app/contracts';
import { apiError } from '../../core/errors/api-error.js';

/**
 * A stub until UL-384: the contract and the routes exist so that clients are generated and the
 * web panel is built on mocks (UL-383); the rules, the table and the queue arrive with UL-384.
 * Nothing is stored, so there is no request to read or cancel, and creating one is refused as
 * unavailable rather than pretending to queue it.
 */
@Injectable()
export class AiRequestsService {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the stub keeps UL-384's signature
  createRequest(body: CreateAiRequest, userId: string): Promise<AiRequest> {
    return Promise.reject(apiError(503, 'service.unavailable'));
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the stub keeps UL-384's signature
  getRequest(requestId: string, userId: string): Promise<AiRequest> {
    return Promise.reject(apiError(404, 'ai.request_not_found'));
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the stub keeps UL-384's signature
  cancelRequest(requestId: string, userId: string): Promise<AiRequest> {
    return Promise.reject(apiError(404, 'ai.request_not_found'));
  }
}
