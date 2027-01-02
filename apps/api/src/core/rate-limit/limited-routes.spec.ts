import { RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { DiscoveryModule, DiscoveryService, MetadataScanner } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { expect, it } from 'vitest';
import { AppModule } from '../../app.module.js';
import { RateLimitGuard } from './rate-limit.guard.js';

/** Which routes `@RateLimit` counts, and against what. A policy a service enforces is not here. */
it('limits exactly these routes (UL-920 and the ones before it)', async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule, DiscoveryModule],
  }).compile();

  try {
    const scanner = new MetadataScanner();
    const limited: string[] = [];
    for (const { metatype } of moduleRef.get(DiscoveryService).getControllers()) {
      if (!metatype) continue;
      const base = String(Reflect.getMetadata(PATH_METADATA, metatype) ?? '');
      const prototype = metatype.prototype as Record<string, object>;
      for (const name of scanner.getAllMethodNames(prototype)) {
        const handler = prototype[name]!;
        const policy = Reflect.getMetadata('rateLimitPolicy', handler) as string | undefined;
        if (policy === undefined) continue;
        // The name alone counts nothing: the guard must be on the route too.
        expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toContain(RateLimitGuard);
        const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler) as number]!;
        const own = String(Reflect.getMetadata(PATH_METADATA, handler) ?? '');
        const path = `/${base}/${own}`.replace(/\/+/g, '/').replace(/(.)\/$/, '$1');
        limited.push(`${policy} ${method} ${path}`);
      }
    }

    const changes = 'message.change';
    const own =
      /^(message\.change|conversation\.open|invite|create|workspace\.create|schedule|push\.test) /;
    expect(limited.filter((line) => own.test(line)).sort()).toEqual(
      [
        `${changes} DELETE /channels/:channelId/messages/:messageId`,
        `${changes} DELETE /channels/:channelId/messages/:messageId/replies/:replyId`,
        `${changes} PUT /channels/:channelId/messages/:messageId/reactions/:emoji`,
        `${changes} DELETE /channels/:channelId/messages/:messageId/reactions/:emoji`,
        `${changes} PUT /channels/:channelId/pins/:messageId`,
        `${changes} DELETE /channels/:channelId/pins/:messageId`,
        'conversation.open POST /workspaces/:slug/direct-messages',
        'create POST /workspaces/:slug/projects',
        'create POST /workspaces/:slug/projects/:key/channels',
        'invite POST /workspaces/:slug/channels/:channelId/invites',
        'invite POST /workspaces/:slug/invites',
        'invite POST /workspaces/:slug/projects/:key/members',
        'workspace.create POST /workspaces',
        'schedule PATCH /scheduled-messages/:scheduledMessageId',
        'push.test POST /push/test',
      ].sort(),
    );
  } finally {
    await moduleRef.close();
  }
});
