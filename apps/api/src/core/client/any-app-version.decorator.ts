import { SetMetadata } from '@nestjs/common';

export const ANY_APP_VERSION_KEY = 'client:anyAppVersion';

/**
 * Serves the route to a native app of any version, below the minimum too (UL-493): the health
 * checks, and `GET /api/config/mobile`, which is how an outdated app learns that it must update.
 */
export const AnyAppVersion = () => SetMetadata(ANY_APP_VERSION_KEY, true);
