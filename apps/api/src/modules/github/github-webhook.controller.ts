import { Controller, Headers, Logger, Post, Req, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { apiError } from '../../core/errors/api-error.js';
import { Public } from '../auth/decorators/public.decorator.js';
import { GithubAppService } from './github-app.service.js';
import { GithubDeliveryService } from './github-delivery.service.js';

// GitHub's delivery GUID: the same on a redelivery, so it is the dedup key (UL-318).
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

  constructor(
    private readonly github: GithubAppService,
    private readonly deliveries: GithubDeliveryService,
  ) {}

  /**
   * 401 for anything not signed with the App's webhook secret (no, a wrong or a malformed
   * signature, a body changed in transit), before any of it is read or stored. A genuine delivery
   * is recorded and queued (UL-318): 202 when it is new work, 200 for a redelivery of one already
   * queued or processed, 503 when the queue is unreachable (GitHub then shows it as failed, to be
   * redelivered). No other work happens here.
   */
  @Post('webhooks')
  @Public()
  async receive(
    // Set by Nest's body parser with `rawBody: true` (main.ts): the bytes GitHub signed.
    @Req() request: { rawBody?: Buffer; body?: unknown },
    @Res({ passthrough: true }) response: { status(code: number): unknown },
    @Headers('x-hub-signature-256') signature: string | undefined,
    @Headers('x-github-event') event: string | undefined,
    @Headers('x-github-delivery') deliveryId: string | undefined,
  ): Promise<void> {
    if (!this.github.verifyWebhookSignature(request.rawBody, signature)) {
      throw apiError(401, 'auth.unauthorized', { message: 'Invalid webhook signature' });
    }
    // Signed but not shaped like a delivery: GitHub always sends both headers and a JSON object.
    if (
      !event ||
      !EVENT_NAME.test(event) ||
      !deliveryId ||
      !DELIVERY_ID.test(deliveryId) ||
      typeof request.body !== 'object' ||
      request.body === null
    ) {
      throw apiError(400, 'request.invalid', { message: 'Not a GitHub delivery' });
    }
    const outcome = await this.deliveries.receive({ deliveryId, event, payload: request.body });
    this.logger.debug(`GitHub delivery ${deliveryId}: ${event}, ${outcome}`);
    response.status(outcome === 'queued' ? 202 : 200);
  }
}
