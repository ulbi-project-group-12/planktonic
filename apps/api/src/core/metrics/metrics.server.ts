import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { MetricsService } from './metrics.service.js';

/** URL of a bound listener; a wildcard address becomes loopback and IPv6 gets its brackets. */
export function listenerUrl(address: Pick<AddressInfo, 'address' | 'family' | 'port'>): string {
  let host = address.address;
  if (host === '0.0.0.0') host = '127.0.0.1';
  else if (host === '::') host = '[::1]';
  else if (address.family === 'IPv6') host = `[${host}]`;
  return `http://${host}:${String(address.port)}`;
}

/** Separate internal HTTP listener for Prometheus. Never routed through the Nest API server. */
@Injectable()
export class MetricsServer implements OnApplicationShutdown {
  private server?: Server;

  constructor(private readonly metricsService: MetricsService) {}

  async listen(port: number, host: string): Promise<void> {
    if (this.server) throw new Error('Metrics server is already listening');

    const server = createServer((request, response) => {
      void this.handle(request.method, request.url, response);
    });
    this.server = server;

    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve();
        });
      });
    } catch (error) {
      this.server = undefined;
      throw error;
    }
  }

  url(): string | undefined {
    const address = this.server?.address();
    if (!address || typeof address === 'string') return undefined;
    return listenerUrl(address);
  }

  async close(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = undefined;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
      server.closeIdleConnections();
    });
  }

  async onApplicationShutdown(): Promise<void> {
    await this.close();
  }

  private async handle(
    method: string | undefined,
    url: string | undefined,
    response: ServerResponse,
  ): Promise<void> {
    if (url !== '/metrics') {
      response.writeHead(404).end();
      return;
    }
    if (method !== 'GET') {
      response.writeHead(405, { allow: 'GET' }).end();
      return;
    }

    try {
      const metrics = await this.metricsService.metrics();
      response.writeHead(200, { 'content-type': this.metricsService.registry.contentType });
      response.end(metrics);
    } catch {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  }
}
