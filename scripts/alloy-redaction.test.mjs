// Query strings stay out of Traefik's access logs: at the source, by a flag in every compose file
// (UL-842), and on the way to Loki, by infra/alloy/config.alloy (UL-564). Run: `pnpm test:root`.
// Docker-free: the RE2 expression of the stage uses nothing JavaScript reads differently, so it is
// taken from the file and applied the way stage.replace does it (the captured group is removed).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const config = readFileSync(new URL('../infra/alloy/config.alloy', import.meta.url), 'utf8');

function redact(line) {
  const block = /selector = "\{service=\\"traefik\\"\}"\s+stage\.replace \{([^}]*)\}/.exec(config);
  assert.ok(block, 'config.alloy has no stage.replace for the traefik service');
  const expression = /expression = `([^`]*)`/.exec(block[1])[1];
  assert.match(block[1], /replace\s+= ""/);
  const match = new RegExp(expression, 'd').exec(line);
  if (!match) return line;
  const [start, end] = match.indices[1];
  return line.slice(0, start) + line.slice(end);
}

/** An access log line as Traefik writes it: Go's JSON, which escapes `&` as \u0026. */
function accessLine(path) {
  const json = JSON.stringify({ RequestMethod: 'GET', RequestPath: path, RequestProtocol: 'H' });
  return json.replaceAll('&', '\\u0026');
}

describe('Traefik lines on their way to Loki', () => {
  it('lose the query string of the request path, search text with it', () => {
    for (const [path, kept] of [
      ['/api/admin/users?q=ada%40example.com&sort=name', '/api/admin/users'],
      [
        '/api/workspaces/acme/search/messages?from=me&q=salary',
        '/api/workspaces/acme/search/messages',
      ],
      ['/api/admin/users?q=a"quote\\back', '/api/admin/users'],
      ['/api/a"b?q=secret', '/api/a"b'],
      ['/api/admin/users?', '/api/admin/users'],
    ]) {
      assert.deepEqual(JSON.parse(redact(accessLine(path))), JSON.parse(accessLine(kept)), path);
    }
  });

  it('are otherwise sent as written', () => {
    for (const line of [accessLine('/api/health'), 'level=info msg="started ?q=x"']) {
      assert.equal(redact(line), line);
    }
  });
});

const root = fileURLToPath(new URL('..', import.meta.url));

/** The command-line flags of a compose file: list items that start with `--`, comments left out. */
function flags(file) {
  const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  return [...text.matchAll(/^\s*-\s+['"]?(--[^\s'"#]+)/gm)].map((match) => match[1].toLowerCase());
}

describe("Traefik's access log in the compose files", () => {
  const files = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '*compose*.yml', '*compose*.yaml'],
    { cwd: root, encoding: 'utf8' },
  )
    .split('\n')
    .filter(Boolean);
  const logging = files.filter((file) =>
    flags(file).some((flag) => /^--accesslog(=true)?$/.test(flag)),
  );

  it('is found where it is known to be on', () => {
    for (const file of [
      'compose.yaml',
      'compose.edge.yml',
      'compose.prod.yml',
      'compose.prod.server.yml',
      'tools/demo-walk/compose.demo.yaml',
    ]) {
      assert.ok(logging.includes(file), file);
    }
  });

  it('drops query strings and request headers wherever it is on', () => {
    for (const file of logging) {
      const all = flags(file);
      const count = (pattern) => all.filter((flag) => pattern.test(flag)).length;
      // One pair per Traefik: a second service in the same file needs its own.
      const enabled = count(/^--accesslog(=true)?$/);
      for (const field of ['queryparameters', 'headers']) {
        const drop = new RegExp(`^--accesslog\\.fields\\.${field}\\.defaultmode=drop$`);
        assert.equal(count(drop), enabled, `${file}: ${field}.defaultmode=drop`);
      }
    }
  });
});
