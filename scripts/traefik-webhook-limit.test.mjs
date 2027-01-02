// The limit on the GitHub webhook path (UL-1067) is Traefik labels of `api`: a second router with
// rateLimit and inFlightReq. Docker-free: the labels are read from the compose text the way compose
// hands them over (no comments, `$$` is `$`, variables filled in, the server file's keys replacing the base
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

/**
 * The value and the inner lines of a key, found by its path, in what compose reads of a file:
 * comments are no setting. Read by indentation: no YAML parser is a dependency of the root package.
 */
function entry(file, ...path) {
  let lines = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
    .split('\n')
    .map((line) => line.replace(/(^|\s)#.*$/, ''))
    .filter((line) => line.trim() !== '');
  let value = '';
  for (const [depth, key] of path.entries()) {
    const head = new RegExp(`^ {${depth * 2}}${key}:(.*)$`);
    const found = lines.flatMap((line, at) => (head.test(line) ? [at] : []));
    assert.equal(found.length, 1, `${file}: ${path.join('.')} has to be written once`);
    value = head.exec(lines[found[0]])[1].trim();
    const rest = lines.slice(found[0] + 1);
    const end = rest.findIndex((line) => line.search(/\S/) <= depth * 2);
    lines = end < 0 ? rest : rest.slice(0, end);
  }
  return { value, lines };
}

/** The `- item` lines of a service's list, such as its `command` or `labels`. */
function list(file, service, key) {
  return entry(file, 'services', service, key).lines.map((line) => {
    assert.match(line, /^ {6}- /, `${file}: ${service}.${key} is a plain list`);
    return line.slice(8);
  });
}

function apiLabels(file) {
  const labels = new Map();
  for (const item of list(file, 'api', 'labels')) {
    const [, key, value] = /^([^=]+)=(.*)$/.exec(item);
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
    const ports = entry('compose.prod.server.yml', 'services', 'traefik', 'ports');
    assert.deepEqual(ports, { value: '!reset []', lines: [] });

    // Whose X-Forwarded-For each Traefik keeps: the edge, Cloudflare's; the stack, the edge's.
    const trust = (file) =>
      list(file, 'traefik', 'command').filter((flag) => flag.includes('.forwardedheaders.'));
    assert.deepEqual(trust('compose.prod.server.yml'), [
      '--entrypoints.web.forwardedheaders.trustedips=10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7',
    ]);
    assert.deepEqual(
      trust('compose.edge.yml'),
      ['web', 'websecure'].map(
        (name) =>
          `--entrypoints.${name}.forwardedheaders.trustedips=\${CLOUDFLARE_IPS:?set CLOUDFLARE_IPS}`,
      ),
    );
  });
});
