// Tests of scripts/clean-images.sh and of the disk check and cleanup calls of scripts/deploy.sh
// (UL-1031), with a fake `docker`, `df` and `curl` on PATH. No Docker is used.
//   node --test --test-reporter=tap scripts/clean-images.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const PREFIX = 'registry.test/team/app';
const tagOf = (n) => `sha-${String(n).padStart(2, '0')}`;

// State in FAKE_STATE (JSON): images [{ref, id, created}], containers [{id, image, ref}],
// free (GB), freeContainerd (GB), freePerImage (GB), failRm [refs], failInspect, failPs,
// failImages [repository], rmStatus, failMigrate, migrateError, migrateSeenIn, failDf (path suffix), rmDelay (ms), onRm {path, text},
// calls [argv].
const FAKE_DOCKER = `#!/usr/bin/env node
const fs = require('fs');
const file = process.env.FAKE_STATE;
const s = JSON.parse(fs.readFileSync(file, 'utf8'));
const a = process.argv.slice(2);
s.calls.push(a.join(' '));
const done = (out = '', code = 0) => {
  fs.writeFileSync(file, JSON.stringify(s));
  if (out) console.log(out);
  process.exit(code);
};
if (a[0] === 'info') done('/var/lib/docker');
if (a[0] === 'images') {
  const repo = a[a.length - 1];
  if (s.failImages.includes(repo)) done('', 1);
  done(s.images.filter((i) => i.ref.startsWith(repo + ':')).map((i) => i.created + '|' + i.id + '|' + i.ref).join('\\n'));
}
// A failing ps still prints: the exit code alone must stop the cleanup.
if (a[0] === 'ps') done(s.containers.map((c) => c.id).join('\\n'), s.failPs ? 1 : 0);
if (a[0] === 'inspect') {
  if (a[2].includes('.State')) done('healthy');
  if (s.failInspect) done('', 1);
  done(s.containers.map((c) => c.image + ' ' + c.ref).join('\\n'));
}
if (a[0] === 'image' && a[1] === 'rm') {
  const ref = a[2];
  if (a.length !== 3 || s.failRm.includes(ref)) done('', s.rmStatus || 1);
  if (s.rmDelay) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, s.rmDelay);
  if (s.onRm) fs.writeFileSync(s.onRm.path, s.onRm.text);
  s.images = s.images.filter((i) => i.ref !== ref);
  s.free += s.freePerImage;
  done();
}
if (a[0] === 'compose') {
  // A migration that ends well only once its own line has reached the file of the deploy's stderr.
  if (s.migrateSeenIn && a.includes('run')) {
    fs.writeSync(1, 'long migration\\n');
    const seen = () => fs.readFileSync(s.migrateSeenIn, 'utf8').includes('long migration');
    for (let i = 0; i < 200 && !seen(); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    done('', seen() ? 0 : 1);
  }
  if (s.failMigrate && a.includes('run')) done(s.migrateError, 1);
  if (a.includes('ps')) {
    const svc = a[a.length - 1];
    done(s.containers.filter((c) => c.svc === svc).map((c) => c.id).join('\\n'));
  }
  const scale = a.find((x) => /^(api|web|worker)=/.test(x));
  if (scale) {
    const [svc, n] = scale.split('=');
    while (s.containers.filter((c) => c.svc === svc).length < Number(n))
      s.containers.push({ id: svc + s.calls.length + '-' + s.containers.length, svc, image: 'x', ref: 'x' });
  }
}
if (a[0] === 'rm') s.containers = s.containers.filter((c) => !a.includes(c.id));
done();
`;

/** A checkout in a temporary directory, with stacks next to it. */
function setup({ images = [], env = {}, ...state } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'clean-images-'));
  const app = join(root, 'staging');
  const bin = join(root, 'bin');
  for (const dir of [join(app, 'scripts'), bin, join(root, 'prod')])
    mkdirSync(dir, { recursive: true });
  for (const name of ['deploy.sh', 'clean-images.sh']) {
    copyFileSync(join('scripts', name), join(app, 'scripts', name));
    chmodSync(join(app, 'scripts', name), 0o755);
  }
  const vars = { IMAGE_PREFIX: PREFIX, COMPOSE_PROJECT_NAME: 'test', APP_HOST: 'app.test', ...env };
  writeFileSync(
    join(app, '.env'),
    Object.entries(vars)
      .map(([k, v]) => `${k}=${v}\n`)
      .join(''),
  );
  const tools = {
    docker: FAKE_DOCKER,
    df: `#!/usr/bin/env node
const s = JSON.parse(require('fs').readFileSync(process.env.FAKE_STATE, 'utf8'));
console.log('Filesystem 1024-blocks Used Available Capacity Mounted');
let status = 0;
for (const path of process.argv.slice(3)) {
  if (s.failDf && path.endsWith(s.failDf)) { status = 1; continue; }
  const free = path.endsWith('containerd') ? (s.freeContainerd ?? s.free) : s.free;
  console.log('disk 1 1 ' + free * 1048576 + ' 1% ' + path);
}
process.exit(status);
`,
    curl: '#!/bin/sh\necho "${CURL_CODE:-200}"\n',
    grep: `#!/bin/sh
case "$FAIL_GREP:$*" in used:*"-e sha256:"* | tags:*"-e sha-"*) exit 2 ;; esac
exec /usr/bin/grep "$@"
`,
    mv: '#!/bin/sh\n[ -z "$FAIL_MV" ] || exit 1\nexec /bin/mv "$@"\n',
    // Not on a Mac without coreutils; records the limit and the command of each call.
    timeout: '#!/bin/sh\necho "$1 $3" >>"$FAKE_STATE.timeouts"\nshift\nexec "$@"\n',
    // deploy.sh uses GNU `sed -i`; BSD sed (macOS) needs an empty suffix.
    ...(process.platform === 'darwin' && {
      sed: '#!/bin/sh\nif [ "$1" = -i ]; then shift; exec /usr/bin/sed -i "" "$@"; fi\nexec /usr/bin/sed "$@"\n',
    }),
  };
  for (const [name, body] of Object.entries(tools)) {
    writeFileSync(join(bin, name), body, { mode: 0o755 });
  }
  // bash 3.2 (macOS) has no mapfile.
  writeFileSync(
    join(root, 'bashrc'),
    'type mapfile >/dev/null 2>&1 || mapfile() { local l n=0; eval "$2=()"; while IFS= read -r l; do eval "$2[n++]=\\$l"; done; }\n',
  );
  const stateFile = join(root, 'state.json');
  writeFileSync(
    stateFile,
    JSON.stringify({
      images,
      // Something always runs on the server.
      containers: [{ id: 'c0', image: 'sha256:running', ref: 'running' }],
      free: 100,
      freePerImage: 0,
      failRm: [],
      failImages: [],
      calls: [],
      ...state,
    }),
  );
  const run = (script, args = [], extraEnv = {}, stderr = 'pipe') => {
    const result = spawnSync('bash', [join(app, 'scripts', script), ...args], {
      encoding: 'utf8',
      input: '',
      stdio: ['pipe', 'pipe', stderr],
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        FAKE_STATE: stateFile,
        BASH_ENV: join(root, 'bashrc'),
        DEPLOY_LOCKED: '1',
        ...extraEnv,
      },
    });
    const after = JSON.parse(readFileSync(stateFile, 'utf8'));
    return {
      status: result.status,
      output: result.stdout + (result.stderr ?? ''),
      calls: after.calls,
      /** [seconds, docker command] of each call that had a time limit. */
      limits: () =>
        readFileSync(`${stateFile}.timeouts`, 'utf8')
          .trim()
          .split('\n')
          .map((line) => [Number(line.split(' ')[0]), line.split(' ')[1]]),
      tags: (repo) =>
        after.images
          .filter((i) => i.ref.startsWith(`${PREFIX}-${repo}:`))
          .map((i) => i.ref.split(':')[1]),
      removed: after.calls.filter((c) => c.startsWith('image rm ')).map((c) => c.split(' ')[2]),
    };
  };
  return { root, app, run, envFile: () => readFileSync(join(app, '.env'), 'utf8') };
}

const image = (repo, tag, n) => ({
  ref: `${PREFIX}-${repo}:${tag}`,
  id: `sha256:${repo}-${tag}`,
  created: `2026-01-${String(n).padStart(2, '0')} 12:00:00 +0000 UTC`,
});
/** sha-01 (oldest) … sha-<count>, listed in a mixed order. */
const builds = (repo, count) =>
  Array.from({ length: count }, (_, i) => image(repo, tagOf(i + 1), i + 1)).sort((a, b) =>
    a.id.split('').reverse().join('').localeCompare(b.id.split('').reverse().join('')),
  );
const tags = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => tagOf(from + i));

describe('clean-images.sh', () => {
  it('keeps the 2 newest sha-* by creation time and removes the rest, oldest first', () => {
    const { run } = setup({ images: [...builds('web', 5), ...builds('api', 4)] });
    const r = run('clean-images.sh');
    assert.equal(r.status, 0, r.output);
    assert.deepEqual(r.removed, [
      ...tags(1, 3).map((t) => `${PREFIX}-web:${t}`),
      ...tags(1, 2).map((t) => `${PREFIX}-api:${t}`),
    ]);
  });

  /** The releases removed of these, given as [tag, day of creation]. */
  const removedReleases = (releases) =>
    setup({ images: releases.map(([tag, day]) => image('web', tag, day)) })
      .run('clean-images.sh')
      .removed.map((ref) => ref.split(':')[1])
      .sort();

  it('keeps the 2 highest release versions, whenever they were created', () => {
    // The older line was built last.
    const releases = [
      ['v0.0.3-rc.2', 1],
      ['v0.0.2-rc.1', 4],
      ['v0.10.0', 2],
      ['v0.9.0', 3],
    ];
    assert.deepEqual(removedReleases(releases), ['v0.0.2-rc.1', 'v0.0.3-rc.2']);
  });

  it('orders release candidates by number and the final release after them', () => {
    const rc = (n) => [`v0.0.6-rc.${n}`, 5];
    // All with one creation time, as a cached build leaves them.
    assert.deepEqual(removedReleases([rc(10), rc(9), rc(2), rc(1)]), [rc(1)[0], rc(2)[0]]);
    assert.deepEqual(removedReleases([rc(3), ['v0.0.6', 5], rc(2), ['v0.0.5', 5]]), [
      'v0.0.5',
      'v0.0.6-rc.2',
    ]);
    assert.deepEqual(removedReleases([rc(2), rc(1), ['v0.0.7-rc.1', 5]]), [rc(1)[0]]);
  });

  it('keeps an old release that a container or a stack uses', () => {
    const images = [1, 2, 3, 4, 5, 6].map((n) => image('web', `v0.${n}.0`, n));
    const s = setup({
      images,
      containers: [{ id: 'c1', image: 'sha256:web-v0.1.0', ref: 'x' }],
      env: { APP_VERSION: 'v0.2.0' },
    });
    writeFileSync(join(s.root, 'prod', '.env.keep-tags'), 'PREVIOUS=v0.3.0\n');
    assert.deepEqual(s.run('clean-images.sh').removed, [`${PREFIX}-web:v0.4.0`]);
  });

  it('keeps other tags, however old, and other repositories', () => {
    const others = [
      image('web', 'latest', 1),
      image('web', 'vnext', 1),
      image('web', 'vtest', 2),
      image('web', 'vintage', 3),
      image('web', 'dev-v1', 1),
      image('web', '0.1.0', 1),
      { ref: 'other/image:sha-old', id: 'sha256:other', created: '2020-01-01' },
    ];
    const r = setup({ images: [...others, ...builds('web', 3)] }).run('clean-images.sh');
    assert.deepEqual(r.removed, [`${PREFIX}-web:sha-01`]);
  });

  it('keeps images of containers, by id or by name', () => {
    const { run } = setup({
      images: builds('web', 6),
      containers: [
        { id: 'c1', image: 'sha256:web-sha-01', ref: 'whatever' },
        { id: 'c2', image: 'sha256:moved', ref: `${PREFIX}-web:sha-02` },
      ],
    });
    assert.deepEqual(
      run('clean-images.sh').removed,
      tags(3, 4).map((t) => `${PREFIX}-web:${t}`),
    );
  });

  it('keeps the given tags and APP_VERSION of this and the neighbouring stacks', () => {
    const s = setup({ images: builds('web', 7), env: { APP_VERSION: 'sha-02' } });
    writeFileSync(join(s.root, 'prod', '.env'), 'APP_VERSION="sha-03"\n');
    const r = s.run('clean-images.sh', ['sha-01', 'sha-04']);
    assert.deepEqual(r.removed, [`${PREFIX}-web:sha-05`]);
  });

  it('removes nothing when it cannot tell what is in use', () => {
    const r = setup({
      images: builds('web', 12),
      containers: [{ id: 'c1', image: 'x', ref: 'x' }],
      failInspect: true,
    }).run('clean-images.sh');
    assert.equal(r.status, 1);
    assert.deepEqual(r.removed, []);
  });

  it('removes nothing when the container list is empty', () => {
    const r = setup({ images: builds('web', 12), containers: [] }).run('clean-images.sh');
    assert.equal(r.status, 1);
    assert.match(r.output, /no containers listed/);
    assert.deepEqual(r.removed, []);
  });

  it('removes nothing when listing the containers fails', () => {
    const r = setup({ images: builds('web', 12), failPs: true }).run('clean-images.sh');
    assert.equal(r.status, 1);
    assert.match(r.output, /cannot list containers/);
    assert.deepEqual(r.removed, []);
  });

  it('exits 1 when a repository cannot be listed, and cleans the other one', () => {
    const images = [...builds('web', 3), ...builds('api', 3)];
    const r = setup({ images, failImages: [`${PREFIX}-web`] }).run('clean-images.sh');
    assert.equal(r.status, 1);
    assert.deepEqual(r.removed, [`${PREFIX}-api:sha-01`]);
  });

  it('removes nothing when a neighbouring .env cannot be read', () => {
    for (const name of ['.env', '.env.keep-tags']) {
      const s = setup({ images: builds('web', 12) });
      writeFileSync(join(s.root, 'prod', name), 'APP_VERSION=sha-01\n', { mode: 0o000 });
      const r = s.run('clean-images.sh');
      assert.equal(r.status, 1);
      assert.match(r.output, /cannot read .*prod/);
      assert.deepEqual(r.removed, []);
    }
  });

  it('reads the tags again before every removal', () => {
    const s = setup({ images: builds('web', 5) });
    const state = JSON.parse(readFileSync(join(s.root, 'state.json'), 'utf8'));
    state.onRm = { path: join(s.root, 'prod', '.env'), text: 'APP_VERSION=sha-02\n' };
    writeFileSync(join(s.root, 'state.json'), JSON.stringify(state));
    assert.deepEqual(
      s.run('clean-images.sh').removed,
      ['sha-01', 'sha-03'].map((t) => `${PREFIX}-web:${t}`),
    );
  });

  it('limits every docker call by the time left', () => {
    const r = setup({ images: builds('web', 3) }).run('clean-images.sh', [], {
      CLEAN_IMAGES_SECONDS: '20',
    });
    assert.equal(r.limits().length, 5);
    assert.ok(
      r.limits().every(([s]) => s > 0 && s <= 20),
      String(r.limits()),
    );
  });

  it('gives a removal longer than other calls', () => {
    const r = setup({ images: builds('web', 3) }).run('clean-images.sh');
    for (const [seconds, command] of r.limits())
      assert.equal(seconds, command === 'image' ? 60 : 30, command);
  });

  it('says that a removal that ran out of time may still finish', () => {
    const r = setup({
      images: builds('web', 3),
      failRm: [`${PREFIX}-web:sha-01`],
      rmStatus: 124,
    }).run('clean-images.sh');
    assert.equal(r.status, 1);
    assert.match(r.output, /sha-01 did not finish in time; Docker may still complete it/);
    assert.doesNotMatch(r.output, /could not remove/);
  });

  it('starts no docker call for the next repository when the time is up', () => {
    const images = [...builds('web', 4), ...builds('api', 4)];
    const r = setup({ images, rmDelay: 6500 }).run('clean-images.sh', [], {
      CLEAN_IMAGES_SECONDS: '6',
    });
    assert.equal(r.status, 0, r.output);
    assert.equal(r.removed.length, 1);
    assert.doesNotMatch(r.output, /cannot list/);
  });

  it('keeps the image and stops when grep fails', () => {
    for (const FAIL_GREP of ['used', 'tags']) {
      const r = setup({ images: builds('web', 3) }).run('clean-images.sh', [], { FAIL_GREP });
      assert.equal(r.status, 1, r.output);
      assert.match(r.output, /cannot compare image names \(grep 2\)/);
      assert.deepEqual(r.removed, []);
    }
  });

  it('logs a failing rm, goes on and exits 1', () => {
    const r = setup({ images: builds('web', 5), failRm: [`${PREFIX}-web:sha-01`] }).run(
      'clean-images.sh',
    );
    assert.equal(r.status, 1);
    assert.match(r.output, /could not remove .*sha-01/);
    assert.deepEqual(r.tags('web').sort(), ['sha-01', ...tags(4, 5)]);
  });

  it('removes at most CLEAN_IMAGES_MAX images, half per repository, within the time limit', () => {
    // Per repository 8 old releases and 8 old builds, the releases created before the builds.
    const images = ['web', 'api'].flatMap((repo) => [
      ...builds(repo, 10).map((i) => ({ ...i, created: `2026-02${i.created.slice(7)}` })),
      ...Array.from({ length: 10 }, (_, n) => image(repo, `v0.${n}.0`, n + 1)),
    ]);
    const r = setup({ images }).run('clean-images.sh');
    assert.equal(r.removed.length, 20);
    // Oldest first across both kinds: the 8 releases, then 2 builds.
    assert.deepEqual(r.tags('api').sort(), [...tags(3, 10), 'v0.8.0', 'v0.9.0']);
    const late = setup({ images }).run('clean-images.sh', [], { CLEAN_IMAGES_SECONDS: '0' });
    assert.deepEqual(late.removed, []);
  });
});

describe('deploy.sh', () => {
  const env = { APP_VERSION: 'sha-01', API_REPLICAS: '1' };

  it('cleans up after a deploy, keeping the new and the previous tag', () => {
    const s = setup({ images: builds('web', 6), env });
    const r = s.run('deploy.sh', ['sha-02']);
    assert.equal(r.status, 0, r.output);
    assert.deepEqual(
      r.removed,
      tags(3, 4).map((t) => `${PREFIX}-web:${t}`),
    );
    assert.ok(
      r.calls.findIndex((c) => c.startsWith('image rm')) >
        r.calls.findLastIndex((c) => c.includes('web=')),
    );
  });

  it('succeeds when the cleanup fails', () => {
    const s = setup({ images: builds('web', 5), env, failRm: [`${PREFIX}-web:sha-02`] });
    const r = s.run('deploy.sh', ['sha-05']);
    assert.equal(r.status, 0, r.output);
    assert.match(r.output, /image cleanup incomplete/);
  });

  it('stops before anything changes when the disk stays full', () => {
    const s = setup({ env, free: 4 });
    const r = s.run('deploy.sh', ['sha-12']);
    assert.equal(r.status, 1);
    assert.match(r.output, /only 4 GB free.*nothing was changed/);
    assert.match(r.output, /Disk space and old images/);
    assert.match(s.envFile(), /^APP_VERSION=sha-01$/m);
    assert.ok(!r.calls.some((c) => c.startsWith('compose')), r.calls.join('\n'));
  });

  it("counts the smaller free space of Docker's and containerd's directories", () => {
    const s = setup({ env, freeContainerd: 3 });
    const r = s.run('deploy.sh', ['sha-12'], { CONTAINERD_ROOT: s.app });
    assert.equal(r.status, 0, 'a directory not named containerd has the free space of Docker');
    const containerd = join(s.root, 'containerd');
    mkdirSync(containerd);
    const low = s.run('deploy.sh', ['sha-13'], { CONTAINERD_ROOT: containerd });
    assert.equal(low.status, 1);
    assert.match(low.output, /only 3 GB free/);
  });

  it('records the previous tag, which a later cleanup keeps', () => {
    const s = setup({ images: builds('web', 6), env });
    assert.equal(s.run('deploy.sh', ['sha-06']).status, 0);
    assert.equal(s.run('deploy.sh', ['sha-06']).status, 0); // a redeploy keeps the record
    writeFileSync(join(s.app, '.env'), `IMAGE_PREFIX=${PREFIX}\nAPP_VERSION=sha-06\n`);
    const r = s.run('clean-images.sh');
    assert.ok(r.tags('web').includes('sha-01'), r.output);
  });

  it('records the tag of a failed migration, which a later cleanup keeps', () => {
    const s = setup({
      images: builds('web', 6),
      env: { APP_VERSION: 'sha-06' },
      failMigrate: true,
    });
    assert.equal(s.run('deploy.sh', ['sha-02']).status, 1);
    const r = s.run('clean-images.sh');
    assert.deepEqual(
      r.removed,
      ['sha-01', 'sha-03', 'sha-04'].map((t) => `${PREFIX}-web:${t}`),
    );
  });

  it('records the tag it replaces before .env stops naming it', () => {
    const s = setup({ images: builds('web', 6), env, failMigrate: true });
    // PREVIOUS names another tag; a cleanup next door must still see the running one.
    writeFileSync(join(s.app, '.env.keep-tags'), 'PREVIOUS=sha-03\n');
    assert.equal(s.run('deploy.sh', ['sha-02']).status, 1);
    assert.match(readFileSync(join(s.app, '.env.keep-tags'), 'utf8'), /^REPLACING=sha-01$/m);
    writeFileSync(join(s.app, '.env'), `IMAGE_PREFIX=${PREFIX}\n`);
    // Kept: sha-01 replaced, sha-02 failed, sha-03 previous, sha-05 and sha-06 newest.
    assert.deepEqual(s.run('clean-images.sh').removed, [`${PREFIX}-web:sha-04`]);
  });

  it('keeps the last version that passed as PREVIOUS, not one that failed its check', () => {
    const s = setup({ images: builds('web', 6), env });
    const deploy = (tag, CURL_CODE = '200') => s.run('deploy.sh', [tag], { CURL_CODE });
    const previous = () =>
      /^PREVIOUS=(.*)$/m.exec(readFileSync(join(s.app, '.env.keep-tags'), 'utf8'))[1];
    assert.equal(deploy('sha-02', '503').status, 1);
    assert.equal(deploy('sha-03', '503').status, 1);
    const good = deploy('sha-04');
    assert.equal(good.status, 0, good.output);
    assert.equal(previous(), 'sha-01');
    assert.ok(good.tags('web').includes('sha-01'), good.output);
    deploy('sha-05');
    assert.equal(previous(), 'sha-04');
    // A redeploy that passes clears the mark.
    deploy('sha-06', '503');
    deploy('sha-06');
    deploy('sha-04');
    assert.equal(previous(), 'sha-06');
  });

  it('names the recorded PREVIOUS after a failed check, also of a redeploy', () => {
    const s = setup({ images: builds('web', 6), env });
    const deploy = (tag) => s.run('deploy.sh', [tag], { CURL_CODE: '503' }).output;
    assert.match(deploy('sha-02'), /to roll back, deploy sha-01$/m);
    assert.match(deploy('sha-03'), /to roll back, deploy sha-01$/m);
    assert.match(deploy('sha-01'), /to roll back, deploy the previous tag$/m, 'never itself');
    // A redeploy that fails its check does not take the place of the recorded one.
    writeFileSync(join(s.app, '.env.keep-tags'), 'PREVIOUS=sha-05\nUNPASSED=sha-01\n');
    assert.match(deploy('sha-03'), /to roll back, deploy sha-05$/m);
    s.run('deploy.sh', ['sha-04']);
    assert.match(readFileSync(join(s.app, '.env.keep-tags'), 'utf8'), /^PREVIOUS=sha-05$/m);
    assert.match(deploy('sha-05'), /to roll back, deploy sha-04$/m);
  });

  it('names no tag after a failed check without a record', () => {
    const s = setup({ env: { API_REPLICAS: '1' } });
    const r = s.run('deploy.sh', ['sha-02'], { CURL_CODE: '503' });
    assert.match(r.output, /to roll back, deploy the previous tag$/m);
  });

  it('shows the migrate output while the migration still runs, and only once', () => {
    const s = setup({ env });
    const log = join(s.root, 'stderr.log');
    const file = join(s.root, 'state.json');
    const state = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...state, migrateSeenIn: log }));
    const fd = openSync(log, 'a');
    const r = s.run('deploy.sh', ['sha-02'], {}, fd);
    closeSync(fd);
    const output = r.output + readFileSync(log, 'utf8');
    assert.equal(r.status, 0, output);
    assert.equal(output.split('long migration').length, 2, output);
  });

  it('keeps FAILED on the migration that failed until a migration passes', () => {
    const s = setup({ env });
    const failed = () =>
      /^FAILED=(.*)$/m.exec(readFileSync(join(s.app, '.env.keep-tags'), 'utf8'))[1];
    const deploy = (tag, migrateError) => {
      const file = join(s.root, 'state.json');
      const state = JSON.parse(readFileSync(file, 'utf8'));
      const failMigrate = migrateError !== undefined;
      writeFileSync(file, JSON.stringify({ ...state, failMigrate, migrateError }));
      return s.run('deploy.sh', [tag]);
    };
    deploy('sha-02', 'P1001 cannot reach the database');
    assert.equal(failed(), 'sha-02');
    assert.match(deploy('sha-03', 'Error: P3018 failed to apply').output, /P3018 failed to apply/);
    assert.equal(failed(), 'sha-03');
    deploy('sha-04', 'Error: P3009 found failed migrations');
    assert.equal(failed(), 'sha-03');
    deploy('sha-05');
    assert.equal(failed(), '');
    deploy('sha-06', 'Error: P3009 found failed migrations');
    assert.equal(failed(), 'sha-06');
  });

  it('records PREVIOUS and FAILED without dropping each other', () => {
    const s = setup({ images: builds('web', 14), env });
    const keep = () =>
      readFileSync(join(s.app, '.env.keep-tags'), 'utf8').trim().split('\n').sort();
    const deploy = (tag, failMigrate) => {
      const file = join(s.root, 'state.json');
      writeFileSync(
        file,
        JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), failMigrate }),
      );
      return s.run('deploy.sh', [tag]);
    };
    deploy('sha-12', false);
    deploy('sha-02', true);
    assert.deepEqual(keep(), ['FAILED=sha-02', 'PREVIOUS=sha-01', 'REPLACING=sha-12']);
    deploy('sha-13', false);
    assert.deepEqual(keep(), ['FAILED=', 'PREVIOUS=sha-12', 'REPLACING=sha-12']);
  });

  it('leaves the record whole when it cannot be written, and keeps a quoted previous tag', () => {
    const s = setup({ images: builds('web', 6), env: { ...env, APP_VERSION: '"sha-01"' } });
    writeFileSync(join(s.app, '.env.keep-tags'), 'FAILED=sha-03\n');
    const r = s.run('deploy.sh', ['sha-06'], { FAIL_MV: '1' });
    assert.equal(r.status, 0, r.output);
    assert.match(r.output, /could not record PREVIOUS=sha-01/);
    assert.equal(readFileSync(join(s.app, '.env.keep-tags'), 'utf8'), 'FAILED=sha-03\n');
    assert.ok(!existsSync(join(s.app, '.env.keep-tags.tmp')));
    assert.ok(r.tags('web').includes('sha-01'), r.output);
  });

  it('deploys with a warning when a disk cannot be measured, but not when a measured one is low', () => {
    const containerd = () => {
      const dir = join(mkdtempSync(join(tmpdir(), 'clean-images-')), 'containerd');
      mkdirSync(dir);
      return { CONTAINERD_ROOT: dir };
    };
    const r = setup({ env, failDf: 'containerd' }).run('deploy.sh', ['sha-12'], containerd());
    assert.equal(r.status, 0, r.output);
    assert.match(r.output, /WARNING: could not read the free space/);
    const low = setup({ env, failDf: 'containerd', free: 2 }).run(
      'deploy.sh',
      ['sha-12'],
      containerd(),
    );
    assert.equal(low.status, 1, low.output);
  });

  it('cleans up first on a full disk, then deploys', () => {
    const s = setup({ images: builds('web', 6), env, free: 3, freePerImage: 1 });
    const r = s.run('deploy.sh', ['sha-02']);
    assert.equal(r.status, 0, r.output);
    assert.match(r.output, /removing old images first/);
    assert.ok(
      r.calls.findIndex((c) => c.startsWith('image rm')) <
        r.calls.findIndex((c) => c.includes(' pull ')),
    );
    assert.ok(r.tags('web').includes('sha-01') && r.tags('web').includes('sha-02'));
  });
});
