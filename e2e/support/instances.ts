import { expect, type Browser, type BrowserContext, type Page } from '@playwright/test';

/**
 * The sticky cookie Traefik sets in front of the api replicas (compose.yaml, architecture §4.1).
 * A request without it goes to the next replica in round robin; a request with it goes to the
 * replica the value names, so every request of one browser, Socket.IO long-polling included, stays
 * on one api process.
 */
export const stickyCookieName = 'io_srv';

/** The api replica a browser context is bound to. */
export interface InstanceBinding {
  /** `instanceId` from `GET /api/health`: the replica's host name. */
  instanceId: string;
  /** The value of the context's `io_srv` cookie. */
  stickyCookie: string;
}

/** A browser of its own (cookies, storage) bound to one api replica. */
export interface BoundBrowser extends InstanceBinding {
  context: BrowserContext;
  page: Page;
}

/** How many fresh cookies a context may draw before binding to a free replica gives up. */
const BIND_ATTEMPTS = 8;

async function stickyCookieOf(context: BrowserContext): Promise<string | undefined> {
  const cookies = await context.cookies();
  return cookies.find((cookie) => cookie.name === stickyCookieName)?.value;
}

/**
 * The replica that answers `GET /api/health` for this context. The request goes through the
 * context's own cookie jar, so it carries the context's `io_srv`, or stores the one Traefik sets.
 */
export async function healthInstanceOf(context: BrowserContext): Promise<string> {
  const response = await context.request.get('/api/health');
  expect(response.ok(), `GET /api/health answered ${String(response.status())}`).toBe(true);
  const body: unknown = await response.json();
  const instanceId = (body as { instanceId?: unknown }).instanceId;
  expect(typeof instanceId, 'GET /api/health returns instanceId').toBe('string');
  return instanceId as string;
}

/**
 * The replica the page's own `fetch` reaches: proves the browser's requests, not only the
 * Playwright request client, carry the sticky cookie.
 */
export async function pageInstanceOf(page: Page): Promise<string> {
  const instanceId = await page.evaluate(async () => {
    const response = await fetch('/api/health', { cache: 'no-store' });
    if (!response.ok) throw new Error(`GET /api/health answered ${String(response.status)}`);
    const body = (await response.json()) as { instanceId?: unknown };
    return body.instanceId;
  });
  expect(typeof instanceId, 'GET /api/health returns instanceId').toBe('string');
  return instanceId as string;
}

/**
 * Binds a context to a replica no other context in `taken` uses. Each attempt drops the context's
 * `io_srv`, so Traefik picks the next replica in round robin and sets a new cookie; with two
 * replicas the second attempt lands on the free one unless another client requested in between.
 */
export async function bindToFreeInstance(
  context: BrowserContext,
  taken: ReadonlySet<string>,
): Promise<InstanceBinding> {
  const seen: string[] = [];
  for (let attempt = 0; attempt < BIND_ATTEMPTS; attempt += 1) {
    await context.clearCookies({ name: stickyCookieName });
    const instanceId = await healthInstanceOf(context);
    const stickyCookie = await stickyCookieOf(context);
    if (!stickyCookie) throw new Error(`the balancer set no ${stickyCookieName} cookie`);
    if (!taken.has(instanceId)) return { instanceId, stickyCookie };
    seen.push(instanceId);
  }
  throw new Error(
    `no free api replica after ${String(BIND_ATTEMPTS)} attempts: got ${seen.join(', ')}, taken ${[...taken].join(', ')}; is the stand running two replicas?`,
  );
}

/**
 * Opens `count` isolated browser contexts (own cookies, localStorage and sessionStorage each),
 * every one bound to a different api replica before its first page loads. Contexts start with no
 * saved session: callers sign each one in as its own user. `options` are the config's `use`
 * values a context needs (Playwright fixtures `baseURL`, `locale`).
 */
export async function openOnDistinctInstances(
  browser: Browser,
  count: number,
  options: { baseURL?: string; locale?: string },
): Promise<BoundBrowser[]> {
  const contexts: BrowserContext[] = [];
  const bound: BoundBrowser[] = [];
  const taken = new Set<string>();
  try {
    for (let index = 0; index < count; index += 1) {
      const context = await browser.newContext(options);
      contexts.push(context);
      const binding = await bindToFreeInstance(context, taken);
      taken.add(binding.instanceId);
      bound.push({ ...binding, context, page: await context.newPage() });
    }
  } catch (error) {
    await Promise.all(contexts.map((context) => context.close()));
    throw error;
  }
  return bound;
}
