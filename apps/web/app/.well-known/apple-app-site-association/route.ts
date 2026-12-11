// Routing only: the handler lives in the FSD `_app` layer (UL-494).
import { appleAppSiteAssociationRoute } from '@/_app/app-links';

// The body comes from the container's environment, read per request.
export const dynamic = 'force-dynamic';

export function GET(): Response {
  return appleAppSiteAssociationRoute();
}
