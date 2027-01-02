// The limit on the GitHub webhook path (UL-1067) is Traefik labels of `api`: a second router with
// rateLimit and inFlightReq. Docker-free: the labels are read from the compose text the way compose
// hands them over (`$$` is `$`, variables filled in, the server file's keys replacing the base
// ones). Run: `pnpm test:root`.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const ENV = { APP_HOST: 'app.example.test', LANDING_HOST: 'example.test' };
const ROUTER = 'traefik.http.routers.api-github-webhook';
const RATE = 'traefik.http.middlewares.github-webhook-rate.ratelimit';
const INFLIGHT = 'traefik.http.middlewares.github-webhook-inflight.inflightreq';

function interpolate(value) {
  // Compose refuses a lone `$`: the end of the path regexp is written `$$`.
  assert.doesNotMatch(value.replaceAll('$$', ''), /\$(?![{A-Za-z_])/, value);
  return value.replace(
    /\$\$|\$\{(\w+)(?::?[-?](?:\$\{(\w+)\}|[^}]*))?\}/g,
    (match, name, fallback) => (match === '$$' ? '$' : (ENV[name] ?? ENV[fallback])),
  );
}

function apiLabels(file) {
  const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const api = /^ {2}api:\n((?: {4}.*\n|\s*\n)+)/m.exec(text)[1];
  const block = /^ {4}labels:\n((?: {6}.*\n)+)/m.exec(api)[1];
  const labels = new Map();
  for (const [, key, value] of block.matchAll(/^ {6}- ([^=\n]+)=(.*)$/gm)) {
    assert.ok(!labels.has(key), `${file}: ${key} is set twice`);
    labels.set(key, interpolate(value));
  }
  return labels;
}

const base = apiLabels('compose.prod.yml');
const server = new Map([...base, ...apiLabels('compose.prod.server.yml')]);
const stacks = [
  ['compose.prod.yml', base, [ENV.APP_HOST], '0'],
  ['with compose.prod.server.yml', server, [ENV.APP_HOST, ENV.LANDING_HOST], '2'],
];

const hosts = (rule) => [...rule.matchAll(/Host\(`([^`]*)`\)/g)].map((match) => match[1]);

describe('the limit on the GitHub webhook path', () => {
  for (const [name, labels, names, depth] of stacks) {
    it(`${name}: a router above api, with both limits, on the api service`, () => {
      assert.equal(labels.get(`${ROUTER}.service`), 'api');
      assert.equal(labels.get(`${ROUTER}.entrypoints`), 'web');
      assert.equal(
        labels.get(`${ROUTER}.middlewares`),
        'github-webhook-rate,github-webhook-inflight',
      );
      // Without a priority of its own a router gets the length of its rule.
      assert.equal(labels.get('traefik.http.routers.api.priority'), undefined);
      const priority = Number(labels.get(`${ROUTER}.priority`));
      assert.ok(priority > labels.get('traefik.http.routers.api.rule').length + 2 * 253);
    });

    it(`${name}: the rule takes the hosts of api and every spelling of the path`, () => {
      const rule = labels.get(`${ROUTER}.rule`);
      assert.deepEqual(hosts(rule), names);
      assert.deepEqual(hosts(rule), hosts(labels.get('traefik.http.routers.api.rule')));
      // One host group and one path matcher, joined by `&&`: nothing else widens or narrows it.
      const shape = rule.replaceAll(/Host\(`[^`]*`\)/g, 'H');
      assert.match(shape, /^(H|\(H \|\| H\)) && PathRegexp\(`[^`]*`\)$/);
      const source = /PathRegexp\(`\(\?i\)([^`]*)`\)/.exec(rule)[1];
      const path = new RegExp(source, 'i');
      for (const url of ['/api/github/webhooks', '/api/github/webhooks/', '/API/GitHub/Webhooks']) {
        assert.match(url, path);
      }
      for (const url of [
        '/api/github/webhooksx',
        '/api/github/webhooks/x',
        '/api/github/webhooks//',
        '/x/api/github/webhooks',
        '/api/github%2Fwebhooks',
        '/api/auth/login',
      ]) {
        assert.doesNotMatch(url, path);
      }
    });

    it(`${name}: the numbers`, () => {
      assert.equal(labels.get(`${RATE}.average`), '20');
      assert.equal(labels.get(`${RATE}.period`), '1s');
      assert.equal(labels.get(`${RATE}.burst`), '100');
      assert.equal(labels.get(`${INFLIGHT}.amount`), '20');
    });

    it(`${name}: both limits count the same sender, never by a header of its own`, () => {
      for (const limit of [RATE, INFLIGHT]) {
        const criterion = [...labels]
          .filter(([key]) => key.startsWith(`${limit}.sourcecriterion.`))
          .map(([key, value]) => [key.slice(`${limit}.sourcecriterion.`.length), value]);
        // No requestHeaderName, requestHost or excludedIPs. Without any of these labels
        // inFlightReq would count per host: one sender would fill it for all.
        assert.deepEqual(Object.fromEntries(criterion), {
          'ipstrategy.depth': depth,
          'ipstrategy.ipv6subnet': '64',
        });
      }
    });
  }

  it('depth 2 is the chain behind the edge: one public entry, no published port here', () => {
    const text = readFileSync(new URL('../compose.prod.server.yml', import.meta.url), 'utf8');
    assert.match(text, /ports: !reset \[\]/);
    assert.match(text, /forwardedheaders\.trustedips=10\.0\.0\.0\/8,/);
    const edge = readFileSync(new URL('../compose.edge.yml', import.meta.url), 'utf8');
    assert.match(edge, /websecure\.forwardedheaders\.trustedips=\$\{CLOUDFLARE_IPS:\?/);
  });
});
