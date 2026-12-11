import {
  type AppLinksConfigResult,
  buildAppleAppSiteAssociation,
  buildAssetLinks,
} from './app-links';

/**
 * Apple's CDN and Android's verifier cache the files themselves; an hour here keeps a config fix
 * from waiting long on any cache in between.
 */
const CACHE_CONTROL = 'public, max-age=3600';

function respond<T>(file: string, result: AppLinksConfigResult<T>): Response {
  if (result.ok) {
    // Always 200 with the body itself: both verifiers refuse a redirect.
    return new Response(JSON.stringify(result.value), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'cache-control': CACHE_CONTROL,
        'x-content-type-options': 'nosniff',
      },
    });
  }
  if (result.reason === 'invalid') {
    // The variable's name only: the value is deployment config.
    console.error(`[app-links] ${file}: ${result.variable} is malformed, serving 404`);
  }
  return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
}

// Both read the environment per request, never at build time: one image serves every stack (the
// route files force dynamic rendering). They take no arguments, so Next's (request, context)
// never reaches them.

/** GET /.well-known/apple-app-site-association (no extension, application/json). */
export function appleAppSiteAssociationRoute(): Response {
  return respond('apple-app-site-association', buildAppleAppSiteAssociation(process.env));
}

/** GET /.well-known/assetlinks.json */
export function assetLinksRoute(): Response {
  return respond('assetlinks.json', buildAssetLinks(process.env));
}
