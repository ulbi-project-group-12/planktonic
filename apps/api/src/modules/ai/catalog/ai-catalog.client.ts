import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { WorkerEnv } from '../../../core/config/worker-env.js';
import { type Catalog, CatalogAnswerError, readCatalog } from './ai-catalog.schema.js';

/** Covers the whole exchange, the body included. The real answer is about 1 MB. */
export const CATALOG_LIMITS = { timeoutMs: 15_000, maxBytes: 5 * 1024 * 1024 } as const;

/** `ai_models` holds one provider's catalog; the regional hosts serve the same one. */
const OPENROUTER_HOST = /^([a-z0-9-]+\.)?openrouter\.ai$/;

/** Whether the endpoint is the one whose models `ai_models` lists. */
export function isOpenRouter(baseUrl: string): boolean {
  return OPENROUTER_HOST.test(new URL(baseUrl).hostname);
}

/** Reads the model catalog of OpenRouter, when OPENAI_BASE_URL points at it. */
@Injectable()
export class AiCatalogClient {
  private readonly logger = new Logger(AiCatalogClient.name);

  constructor(private readonly config: ConfigService<WorkerEnv, true>) {}

  /**
   * The catalog, or null when no provider or another one is configured. Throws CatalogAnswerError for anything
   * but a complete, readable answer; the messages never quote the answer or the address.
   */
  async fetchCatalog(
    limits: { timeoutMs: number; maxBytes: number } = CATALOG_LIMITS,
  ): Promise<Catalog | null> {
    const baseUrl = this.config.get('OPENAI_BASE_URL', { infer: true });
    if (!baseUrl) return null;
    // Another provider's models must neither replace nor switch off the stored ones.
    if (!isOpenRouter(baseUrl)) {
      this.logger.log('OPENAI_BASE_URL is not OpenRouter: the model catalog is not synced');
      return null;
    }
    const text = await this.download(`${baseUrl.replace(/\/+$/, '')}/models`, limits);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      // The parser's own message quotes the text.
      throw new CatalogAnswerError('it is not JSON');
    }
    return readCatalog(body);
  }

  private async download(
    url: string,
    { timeoutMs, maxBytes }: { timeoutMs: number; maxBytes: number },
  ): Promise<string> {
    try {
      // The catalog is public, so the API key is not sent.
      const response = await fetch(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new CatalogAnswerError(`status ${String(response.status)}`);
      }
      const body: AsyncIterable<Uint8Array> | null = response.body;
      const chunks: Uint8Array[] = [];
      let size = 0;
      // Counted while reading, after decompression: a Content-Length may be absent or wrong.
      // Leaving the loop cancels the rest of the download.
      for await (const chunk of body ?? []) {
        size += chunk.byteLength;
        if (size > maxBytes) throw new CatalogAnswerError('it is too large');
        chunks.push(chunk);
      }
      return Buffer.concat(chunks).toString('utf8');
    } catch (error) {
      if (error instanceof CatalogAnswerError) throw error;
      throw new CatalogAnswerError(
        `the request failed (${error instanceof Error ? error.name : 'unknown error'})`,
      );
    }
  }
}
