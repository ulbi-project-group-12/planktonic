import { Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import { AccessMetadata } from '../../core/access/access.metadata.js';
import { AdminWorkspacesController } from './admin-workspaces.controller.js';

describe('AdminWorkspacesController', () => {
  it.each(['list', 'card'] as const)(
    'serves %s to a platform admin in Admin Mode only',
    (route) => {
      const handler = AdminWorkspacesController.prototype[route];

      // No `adminMode: 'optional'`: the rule then requires an open mode.
      expect(new Reflector().get(AccessMetadata, handler)).toEqual({
        kind: 'platform',
        permission: 'platform.workspaces.read',
      });
    },
  );
});
