import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { DiscoveryModule, DiscoveryService, MetadataScanner } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { AppModule } from '../../app.module.js';

/** Every route of the app as `METHOD /api/template` (Express `:param` syntax). */
export async function appRoutes(): Promise<{ method: string; path: string }[]> {
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule, DiscoveryModule],
  }).compile();
  try {
    const discovery = moduleRef.get(DiscoveryService);
    const scanner = new MetadataScanner();
    const routes: { method: string; path: string }[] = [];
    for (const { metatype } of discovery.getControllers()) {
      if (!metatype) continue;
      const base = String(Reflect.getMetadata(PATH_METADATA, metatype) ?? '');
      const prototype = metatype.prototype as Record<string, unknown>;
      for (const name of scanner.getAllMethodNames(prototype)) {
        const handler = prototype[name];
        if (typeof handler !== 'function' || !Reflect.hasMetadata(METHOD_METADATA, handler)) {
          continue;
        }
        const method =
          RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler) as number] ?? 'UNKNOWN';
        const own = String(Reflect.getMetadata(PATH_METADATA, handler) ?? '');
        const path = ['/api', base, own]
          .join('/')
          .replace(/\/+/g, '/')
          .replace(/(.)\/$/, '$1');
        routes.push({ method, path });
      }
    }
    return routes;
  } finally {
    await moduleRef.close();
  }
}
