import { Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import { AccessMetadata } from '../../core/access/access.metadata.js';
import { AdminOverviewController } from './admin-overview.controller.js';

describe('AdminOverviewController', () => {
  it.each(['stats', 'users', 'user'] as const)(
    'serves %s to a platform admin in Admin Mode only',
    (route) => {
      const handler = AdminOverviewController.prototype[route];

      // No `adminMode: 'optional'`: the rule then requires an open mode.
      expect(new Reflector().get(AccessMetadata, handler)).toEqual({
        kind: 'platform',
        permission: 'platform.users.read',
      });
    },
  );
});
