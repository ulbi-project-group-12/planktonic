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

// Read line by line, not with a YAML parser: CI runs this file without `pnpm install` (the
// `alerts` job). So it accepts one way of writing the flags and fails on every other one.
const FLAG_LINE = /^\s*-\s+(['"]?)(--accesslog[^\s'"]*)\1\s*$/i;
const STATIC_CONFIG =
  /--configfile|\/traefik\.(ya?ml|toml)\b|(:|target:\s*)\/etc\/traefik\/?(:ro)?['"]?\s*$/i;

/** Why the text of a compose file may let a query or a header into a Traefik access log. */
function problems(text) {
  const found = [];
  /** Access log flags per service, lower case. */
  const services = new Map();
  let section = '';
  let service = '';
  let inCommand = false;
  for (const line of text.split('\n').map((raw) => raw.replace(/(^|\s)#.*$/, ''))) {
    section = /^([\w-]+):/.exec(line)?.[1] ?? section;
    // A line at a service's indent or above ends the service: a name not read here is no name.
    if (/^ {0,2}\S/.test(line)) service = /^ {2}(['"]?)([\w.-]+)\1:/.exec(line)?.[2] ?? '';
    if (/^ {0,4}[^\s-]/.test(line)) inCommand = /^ {4}command:\s*$/.test(line);
    if (/TRAEFIK_ACCESSLOG/i.test(line)) {
      found.push(`${service}: set the access log by command flags, not by the environment`);
    }
    if (STATIC_CONFIG.test(line)) {
      found.push(`${service}: set Traefik up by command flags, not by a static config file`);
    }
    if (!/--accesslog/i.test(line)) continue;
    const flag = FLAG_LINE.exec(line)?.[2];
    if (!flag || section !== 'services' || !service || !inCommand) {
      found.push(`${service}: write each access log flag as its own "- --…" line of a command`);
      continue;
    }
    // Flag names ignore case; a value is taken as written.
    const read = flag.replace(/^[^=]+/, (name) => name.toLowerCase());
    services.set(service, [...(services.get(service) ?? []), read]);
  }
  for (const [name, flags] of services) {
    // Any access log option turns the log on, `--accesslog.format=json` alone too.
    if (flags.every((flag) => flag === '--accesslog=false')) continue;
    for (const field of ['queryparameters', 'headers']) {
      const mode = `--accesslog.fields.${field}.defaultmode`;
      const set = flags.filter((flag) => flag.startsWith(mode));
      if (set.length === 0 || set.some((flag) => flag !== `${mode}=drop`)) {
        found.push(`${name}: needs ${mode}=drop, and no other value of it`);
      }
    }
    for (const flag of flags) {
      if (flag.startsWith('--accesslog.fields.headers.names.') && !/=(drop|redact)$/.test(flag)) {
        found.push(`${name}: ${flag} keeps a header`);
      }
    }
  }
  return found;
}

describe("Traefik's access log in the compose files", () => {
  const files = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '*compose*.yml', '*compose*.yaml'],
    { cwd: root, encoding: 'utf8' },
  )
    .split('\n')
    .filter(Boolean);
  const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

  it('holds no query strings or headers', () => {
    // The files known to log, so that a listing that finds nothing cannot pass.
    for (const file of [
      'compose.yaml',
      'compose.edge.yml',
      'compose.prod.yml',
      'compose.prod.server.yml',
      'tools/demo-walk/compose.demo.yaml',
    ]) {
      assert.ok(files.includes(file) && /--accesslog=true/.test(read(file)), file);
    }
    for (const file of files) assert.deepEqual(problems(read(file)), [], file);
  });

  it('is refused when written any other way', () => {
    const drop = [
      '--accesslog.fields.queryparameters.defaultmode=drop',
      '--accesslog.fields.headers.defaultmode=drop',
    ];
    const compose = (...lines) => ['services:', '  traefik:', ...lines, ''].join('\n');
    const command = (...flags) => compose('    command:', ...flags.map((f) => `      - ${f}`));
    assert.deepEqual(problems(command('--accesslog=true', ...drop)), []);
    assert.deepEqual(problems(command('--accesslog=false')), []);
    for (const text of [
      command('--accesslog=true'),
      command('--accesslog.format=json'),
      command('--accesslog=true', drop[0]),
      command('--accesslog=true', ...drop, drop[0].replace('=drop', '=keep')),
      command('--accesslog=true', ...drop, '--accesslog.fields.headers.defaultmode=redact'),
      command('--accesslog=true', ...drop, '--accesslog.fields.headers.names.Referer=keep'),
      // The pair of one service does not cover another.
      `${command('--accesslog=true', ...drop)}  other:\n    command:\n      - --accesslog=true\n`,
      `${command('--accesslog=true', ...drop)}  '123':\n    command:\n      - --accesslog=true\n`,
      compose('    command: ["--accesslog=true"]'),
      compose('    command: --accesslog=true'),
      compose('    environment:', '      TRAEFIK_ACCESSLOG: "true"'),
      compose('    environment:', '      - TRAEFIK_ACCESSLOG=true'),
      command('--configfile=/etc/traefik/static.yml'),
      compose('    volumes:', '      - ./traefik.yml:/etc/traefik/traefik.yml:ro'),
      compose('    volumes:', '      - ./infra/traefik:/etc/traefik:ro'),
      // Only `drop` as documented: the value's case is not assumed to be free.
      command('--accesslog=true', drop[0].replace('=drop', '=DROP'), drop[1]),
      // A service whose name this reader does not know, after one that is set up well.
      `${command('--accesslog=true', ...drop)}  ? other\n  :\n    command:\n      - --accesslog=true\n`,
      // Flags outside `command` reach no Traefik.
      [
        command('--accesslog=true'),
        '    x-log-flags:',
        ...drop.map((flag) => `      - ${flag}`),
        '',
      ].join('\n'),
      `x-log-flags:\n  - ${drop[0]}\n${command('--accesslog=true', ...drop)}`,
    ]) {
      assert.notDeepEqual(problems(text), [], text);
    }
  });
});
