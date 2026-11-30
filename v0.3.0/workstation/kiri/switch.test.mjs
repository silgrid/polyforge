// carries: v0.3.0/workstation/kiri/switch.mjs, v0.3.0/workstation/kiri/start.mjs
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { link, mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const switchUrl = new URL('./switch.mjs', import.meta.url).href;
const fakeDocker = fileURLToPath(new URL('./fixtures/switch-docker.mjs', import.meta.url));
const old = 'a'.repeat(64);
const candidate = 'b'.repeat(64);
const rollback = 'c'.repeat(64);
const stranger = 'd'.repeat(64);
const previousId = `sha256:${'e'.repeat(64)}`;
const candidateId = `sha256:${'f'.repeat(64)}`;
const platform = 'linux/arm64';
const origin = 'http://127.0.0.1:30143';
const password = 'kiri fixture € password';
const cookie = `pi_web_session=${'g'.repeat(43)}`;
const originalVolumes = { state: 'polyforge-kiri-state', workspace: 'polyforge-kiri-workspace' };
const overrides = ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_TLS', 'DOCKER_TLS_VERIFY',
  'DOCKER_API_VERSION', 'DOCKER_DEFAULT_PLATFORM'];

async function fixture(t, changes = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'kiri-switch-fixture-'));
  const manifest = join(dir, 'manifest.json');
  const archive = join(dir, 'archive.tar');
  const docker = join(dir, 'docker');
  const db = join(dir, 'db.json');
  const events = join(dir, 'events.jsonl');
  const config = join(dir, 'docker.json');
  const seed = Buffer.from('synthetic docker save\n');
  const sha256 = createHash('sha256').update(seed).digest('hex');
  const volumes = changes.volumes ?? originalVolumes;
  const supplied = changes.supplied ?? old;
  const readDb = () => JSON.parse(readFileSync(db, 'utf8'));
  const mounts = Object.entries(volumes).map(([key, Name]) => ({
    Type: 'volume', Name, Destination: key === 'state' ? '/var/lib/polyforge/station' : '/workspace', RW: true,
  }));
  const server = createServer(async (req, res) => {
    try {
      const state = readDb();
      const role = Object.values(state.containers)[0]?.role;
      let raw = '';
      for await (const chunk of req) raw += chunk;
      assert.equal(req.headers.host, '127.0.0.1:30143');
      const respond = (status, value, headers = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify(value));
      };
      if (req.method === 'GET') {
        assert.equal(req.url, '/api/web-auth');
        assert.equal(req.headers.cookie, undefined);
        appendFileSync(events, `${JSON.stringify({ http: 'health', role })}\n`);
        if ((role === 'candidate' && changes.unhealthy) || (role === 'rollback' && changes.rollbackUnhealthy)) {
          respond(503, { error: 'starting' });
        } else respond(200, { enabled: true, authenticated: false });
        return;
      }
      assert.equal(req.headers.origin, origin);
      assert.equal(req.headers['content-type'], 'application/json');
      assert.equal(req.method, 'POST');
      assert.equal(role, 'old');
      const body = JSON.parse(raw);
      if (req.url === '/api/web-auth') {
        appendFileSync(events, `${JSON.stringify({ http: 'login' })}\n`);
        assert.deepEqual(body, { password });
        assert.equal(req.headers.cookie, undefined);
        if (changes.rejectAuth) respond(401, { error: 'fixture auth' });
        else respond(200, { ok: true }, { 'set-cookie': [
          'unrelated=ignore; Path=/', `${cookie}; Path=/; HttpOnly; SameSite=Strict`,
        ] });
        return;
      }
      assert.equal(req.url, '/api/workstation/maintenance');
      assert.equal(req.headers.cookie, cookie);
      assert.deepEqual(Object.keys(body), ['action']);
      appendFileSync(events, `${JSON.stringify({ http: body.action })}\n`);
      if (body.action === 'enter') {
        if (changes.enter === 'busy') return respond(409, { maintenance: true });
        if (changes.enter === 'redirect') return respond(302, {}, { location: `${origin}/other` });
        state.lease = true;
        writeFileSync(db, JSON.stringify(state));
        if (changes.enter === 'drop') return res.destroy();
        else if (changes.enter === 'false') return respond(200, { maintenance: 'true' });
        respond(200, { maintenance: true });
      } else {
        assert.equal(body.action, 'leave');
        if (changes.leaveFailure) return respond(503, {});
        state.lease = false;
        writeFileSync(db, JSON.stringify(state));
        respond(200, { maintenance: false });
      }
    } catch (error) {
      t.diagnostic(`HTTP fixture failed: ${error.message}`);
      appendFileSync(events, `${JSON.stringify({ http: 'fixture-failure' })}\n`);
      res.destroy();
    }
  });
  t.after(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(30143, '127.0.0.1', resolve));
  const state = { containers: { [old]: { id: old, role: 'old', name: '/polyforge-kiri-workstation', image: previousId, mounts } },
    volumes: Object.fromEntries(Object.values(volumes).map(name => [name, null])) };
  await Promise.all([
    writeFile(docker, '#!/bin/sh\nexec "$KIRI_FIXTURE_NODE" "$KIRI_FIXTURE_DOCKER" "$@"\n', { mode: 0o700 }),
    writeFile(manifest, JSON.stringify({ sha256: changes.badArchive ? '0'.repeat(64) : sha256, imageId: candidateId, platform })),
    writeFile(archive, seed), writeFile(events, ''), writeFile(db, JSON.stringify(state)),
    writeFile(config, JSON.stringify({ dir, db, events, password, sha256, overrides, old, candidate, rollback, stranger,
      previousId, candidateId, ...changes, volumes })),
  ]);
  for (const [key, name] of Object.entries(volumes)) {
    const root = join(dir, name);
    await mkdir(root);
    await mkdir(join(root, '.git'));
    await writeFile(join(root, 'schema'), `old ${key}`, { mode: 0o640 });
    await writeFile(join(root, '.git', 'config'), 'repo');
    await link(join(root, '.git', 'config'), join(root, '.git', 'config.link'));
    await symlink('/outside-fixture', join(root, 'external-link'));
  }
  if (changes.specialFile) await exec('mkfifo', [join(dir, volumes.workspace, 'unsupported.fifo')]);
  const env = { ...process.env, ...Object.fromEntries(overrides.map(key => [key, 'fixture override'])),
    PATH: `${dir}${delimiter}${process.env.PATH}`, PF_STATION_PASSWORD: password, KIRI_FIXTURE: config,
    KIRI_FIXTURE_NODE: process.execPath, KIRI_FIXTURE_DOCKER: fakeDocker };
  const input = { container: supplied, manifest, archive, previous: { imageId: previousId, platform, volumes: changes.volumes },
    healthTimeoutMs: 300 };
  const output = await exec(process.execPath, ['--input-type=module', '-e', `
    import { readFileSync } from 'node:fs';
    import { switchLocal } from ${JSON.stringify(switchUrl)};
    if (${Boolean(changes.leaseBudgetExceeded)}) {
      const now = performance.now.bind(performance);
      Object.defineProperty(performance, 'now', { value: () =>
        now() + (JSON.parse(readFileSync(${JSON.stringify(db)}, 'utf8')).cloned ? 51_000 : 0) });
    }
    console.log(JSON.stringify(await switchLocal({ ...JSON.parse(process.argv[1]), password: process.env.PF_STATION_PASSWORD })));
  `, JSON.stringify(input)], { env, timeout: 20_000 });
  assert.equal(output.stderr, '');
  assert.ok(!output.stdout.includes(password) && !output.stdout.includes(cookie));
  const trace = (await readFile(events, 'utf8')).split('\n').filter(Boolean).map(JSON.parse);
  assert.ok(!trace.some(e => e.http === 'fixture-failure'));
  assert.ok(!JSON.stringify(trace).includes(password) && !JSON.stringify(trace).includes(cookie));
  assert.ok(!trace.some(e => e.args?.[0] === 'volume' && e.args[1] === 'rm'));
  return { result: JSON.parse(output.stdout), trace, db: readDb(), dir, volumes,
    stops: trace.filter(e => e.args?.slice(0, 2).join(' ') === 'container stop').map(e => e.args.at(-1)),
    http: trace.filter(e => e.http).map(e => e.http), launches: trace.filter(e => e.args?.[1] === '--detach') };
}

async function assertVolumes(f) {
  for (const key of ['state', 'workspace']) {
    const original = join(f.dir, f.volumes[key]);
    const clone = join(f.dir, f.result.candidate.volumes[key]);
    assert.notEqual(clone, original);
    assert.equal(await readFile(join(original, 'schema'), 'utf8'), `old ${key}`);
    assert.equal(await readFile(join(clone, 'schema'), 'utf8'), `migrated ${key}`);
    assert.equal((await stat(join(clone, 'schema'))).mode & 0o777, 0o640);
    assert.equal(await readlink(join(clone, 'external-link')), '/outside-fixture');
    assert.equal((await stat(join(clone, '.git', 'config'))).ino, (await stat(join(clone, '.git', 'config.link'))).ino);
  }
}

test('stages and verifies first, then snapshots both volumes in maintenance before stopping the exact old ID', async t => {
  const f = await fixture(t);
  assert.equal(f.result.status, 'switched');
  assert.equal(f.result.reason, 'ok');
  assert.equal(f.result.container, candidate);
  assert.deepEqual(f.result.deployment, f.result.candidate);
  assert.equal(f.result.deployment.imageId, candidateId);
  assert.equal(f.result.url, `${origin}/app/`);
  assert.deepEqual(f.stops, [old]);
  assert.deepEqual(f.http, ['login', 'enter', 'health']);
  const index = predicate => f.trace.findIndex(predicate);
  assert.ok(index(e => e.args?.[0] === 'image' && e.args.at(-1) === candidateId) < index(e => e.http === 'login'));
  assert.ok(index(e => e.http === 'enter') < index(e => e.args?.[0] === 'volume' && e.args[1] === 'create'));
  assert.ok(index(e => e.args?.[0] === 'run' && e.args[1] === '--rm') < index(e => e.args?.[1] === 'stop'));
  const stopIndex = index(e => e.args?.[1] === 'stop');
  assert.equal(f.trace[stopIndex - 1].args.at(-1), old);
  assert.equal(f.trace[stopIndex - 1].args[1], 'inspect');
  await assertVolumes(f);
});

test('candidate schema migration is isolated and health failure restores the pinned old image on the original pair', async t => {
  const nonce = '1'.repeat(32);
  const f = await fixture(t, { unhealthy: true,
    volumes: { state: `polyforge-kiri-state-${nonce}`, workspace: `polyforge-kiri-workspace-${nonce}` } });
  assert.equal(f.result.status, 'rolled-back');
  assert.equal(f.result.reason, 'health-candidate');
  assert.equal(f.result.container, rollback);
  assert.deepEqual(f.result.deployment, { imageId: previousId, platform, volumes: f.volumes });
  assert.deepEqual(f.stops, [old, candidate]);
  assert.deepEqual(f.launches.map(e => e.args.at(-1)), [candidateId, previousId]);
  assert.ok(f.trace.some(e => e.http === 'health' && e.role === 'rollback'));
  await assertVolumes(f);
});

for (const [name, changes, reason, http, maintenance] of [
  ['invalid archive', { badArchive: true }, 'prepare-candidate', [], 'not-entered'],
  ['remote context', { endpoint: 'ssh://fixture' }, 'prepare-candidate', [], 'not-entered'],
  ['candidate platform mismatch', { rejectImage: true }, 'prepare-candidate', [], 'not-entered'],
  ['stranger not owned by the shell', { supplied: stranger }, 'verify-previous', [], 'not-entered'],
  ['old image mismatch', { wrongOld: true }, 'verify-previous', [], 'not-entered'],
  ['unsupported Docker volume', { unsupportedVolume: true }, 'verify-previous', [], 'not-entered'],
  ['shared Docker volume', { sharedVolume: true }, 'verify-previous', [], 'not-entered'],
  ['failed authentication', { rejectAuth: true }, 'authenticate', ['login'], 'not-entered'],
  ['busy maintenance', { enter: 'busy' }, 'maintenance-busy', ['login', 'enter'], 'not-entered'],
  ['dropped maintenance response', { enter: 'drop' }, 'maintenance-unconfirmed', ['login', 'enter', 'leave'], 'released'],
  ['non-boolean maintenance response', { enter: 'false' }, 'maintenance-unconfirmed', ['login', 'enter', 'leave'], 'released'],
  ['maintenance redirect', { enter: 'redirect' }, 'maintenance-unconfirmed', ['login', 'enter', 'leave'], 'released'],
  ['snapshot subprocess failure', { snapshotFailure: true }, 'snapshot', ['login', 'enter', 'leave'], 'released'],
  ['unsupported live volume file', { specialFile: true }, 'snapshot', ['login', 'enter', 'leave'], 'released'],
  ['expired cutover budget', { leaseBudgetExceeded: true }, 'revalidate-before-stop', ['login', 'enter', 'leave'], 'released'],
]) {
  test(`keeps the old ID on ${name}`, async t => {
    const f = await fixture(t, changes);
    assert.equal(f.result.status, 'unchanged');
    assert.equal(f.result.reason, reason);
    assert.equal(f.result.maintenance, maintenance);
    assert.deepEqual(f.http, http);
    assert.deepEqual(f.stops, []);
    assert.deepEqual(f.launches, []);
    assert.deepEqual(Object.keys(f.db.containers), [old]);
  });
}

for (const [name, changes, status, reason, stops] of [
  ['old identity changes after snapshot', { changeOld: true }, 'recovery-required', 'revalidate-before-stop', []],
  ['maintenance release not confirmed', { enter: 'drop', leaveFailure: true }, 'recovery-required', 'maintenance-unconfirmed', []],
  ['stop error leaves old running', { ambiguousStop: 'running' }, 'recovery-required', 'stop-previous', [old]],
  ['stop error after old removal', { ambiguousStop: 'removed' }, 'rolled-back', 'stop-previous', [old]],
  ['same-name stranger after stop', { nameCollision: true }, 'recovery-required', 'launch-candidate', [old]],
  ['candidate run creates container then loses reply', { lostRunReply: true }, 'rolled-back', 'launch-candidate', [old, candidate]],
  ['candidate wildcard port', { badMapping: true }, 'rolled-back', 'health-candidate', [old, candidate]],
  ['candidate cannot be stopped', { unhealthy: true, candidateStopFailure: 'running' }, 'recovery-required', 'health-candidate', [old, candidate]],
  ['candidate stop error after candidate removal', { unhealthy: true, candidateStopFailure: 'removed' }, 'rolled-back', 'health-candidate', [old, candidate]],
  ['old image disappears before rollback', { unhealthy: true, loseOldImage: true }, 'recovery-required', 'health-candidate', [old, candidate]],
  ['rollback does not become healthy', { unhealthy: true, rollbackUnhealthy: true }, 'recovery-required', 'health-candidate', [old, candidate]],
]) {
  test(`reports ${name}`, async t => {
    const f = await fixture(t, changes);
    assert.equal(f.result.status, status);
    assert.equal(f.result.reason, reason);
    assert.deepEqual(f.stops, stops);
    if (changes.changeOld) assert.deepEqual(f.http, ['login', 'enter']);
    if (changes.ambiguousStop === 'running') assert.equal(f.result.maintenance, 'released');
    if (changes.nameCollision) {
      assert.deepEqual(Object.keys(f.db.containers), [stranger]);
      assert.equal(f.result.recoveryReason, 'launch-rollback');
    }
    if (changes.candidateStopFailure === 'running') {
      assert.deepEqual(f.launches.map(e => e.args.at(-1)), [candidateId]);
      assert.equal(f.result.recoveryReason, 'remove-candidate');
    }
    if (changes.loseOldImage) assert.equal(f.result.recoveryReason, 'verify-rollback');
    if (changes.rollbackUnhealthy) {
      assert.equal(f.result.rollbackContainer, rollback);
      assert.equal(f.result.recoveryReason, 'health-rollback');
    }
    if (status === 'rolled-back') assert.equal(f.result.container, rollback);
    if (status === 'recovery-required') assert.equal(f.result.container, undefined);
  });
}
