import { Controller, Headers, HttpCode, Logger, Post, Req } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { apiError } from '../../core/errors/api-error.js';
import { Public } from '../auth/decorators/public.decorator.js';
import { GithubAppService } from './github-app.service.js';

// GitHub's delivery GUID: the same on a redelivery, so it becomes the dedup key (UL-318).
const DELIVERY_ID = /^[0-9a-f-]{1,64}$/i;
const EVENT_NAME = /^[a-z_]{1,64}$/;

/**
 * The one entry point of every GitHub event (UL-317, architecture §8 "Webhook"): open to the
 * internet, so it trusts nothing but the signature. Public to the session guard (GitHub has no
 * session); every other route of the module keeps the guard. Not in the API document: GitHub,
 * not a client, calls it.
 */
@ApiExcludeController()
@Controller('github')
export class GithubWebhookController {
  private readonly logger = new Logger(GithubWebhookController.name);

  constructor(private readonly github: GithubAppService) {}

  /**
   * 202 for a delivery signed with the App's webhook secret, 401 for anything else (no, a wrong
   * or a malformed signature, a body changed in transit), before any of it is read or stored.
   * Storing and queueing the delivery come with UL-318.
   */
  @Post('webhooks')
  @Public()
  @HttpCode(202)
  receive(
    // Set by Nest's body parser with `rawBody: true` (main.ts): the bytes GitHub signed.
    @Req() request: { rawBody?: Buffer },
    @Headers('x-hub-signature-256') signature: string | undefined,
    @Headers('x-github-event') event: string | undefined,
    @Headers('x-github-delivery') deliveryId: string | undefined,
  ): void {
    if (!this.github.verifyWebhookSignature(request.rawBody, signature)) {
      throw apiError(401, 'auth.unauthorized', { message: 'Invalid webhook signature' });
    }
    // Signed but not shaped like a delivery: GitHub always sends both headers.
    if (!event || !EVENT_NAME.test(event) || !deliveryId || !DELIVERY_ID.test(deliveryId)) {
      throw apiError(400, 'request.invalid', { message: 'Missing GitHub delivery headers' });
    }
    this.logger.debug(`GitHub delivery ${deliveryId}: ${event}`);
  }
}
