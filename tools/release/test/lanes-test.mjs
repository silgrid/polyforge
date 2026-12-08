// lanes-test.mjs: lib/lanes.mjs (the lanes step's publisher) against a fake AIHub registry in this process: the
// decision per entry (new name, same hash, older hash, next version), the blockers that keep every write back (market
// closed or absent, a non-admin key, another publisher, a deleted name, a kind mismatch), the table-to-files hash
// check, the key file's mode, and the rerun that publishes nothing. lanes.mjs runs as a child with an empty
// environment; the codec is this checkout's pf-core.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const here = import.meta.dirname;
const lanes = join(here, '..', 'lib', 'lanes.mjs');
const codecPath = join(here, '..', '..', '..', 'packages', 'pf-core', 'src', 'aihub', 'workflowarchive.ts');
const codec = await import(codecPath);
const ADMIN = 'adminkey-0123456789';
const WRITER = 'writerkey-0123456789';

function makeTree(root, laneTag) {
  const wf = join(root, 'workflows');
  mkdirSync(join(wf, 'alpha', 'steps'), { recursive: true });
  writeFileSync(join(wf, 'alpha', 'workflow.yaml'), `contract: 2\nname: alpha\n# ${laneTag}\n`);
  writeFileSync(join(wf, 'alpha', 'steps', 'build.md'), '# build\n');
  mkdirSync(join(wf, '_schedules', 'nightly'), { recursive: true });
  writeFileSync(join(wf, '_schedules', 'nightly', 'schedule.yaml'), 'contract: 1\nname: nightly\n');
  mkdirSync(join(wf, '_schedules', 'keepalive'), { recursive: true });
  writeFileSync(join(wf, '_schedules', 'keepalive', 'schedule.yaml'), 'contract: 1\nname: keepalive\n');
  return wf;
}

function hashOf(dir, paths) {
  const files = paths.map((p) => ({ path: p, bytes: Buffer.from(readFileSync(join(dir, p))) }));
  return codec.workflowArchiveHash(codec.encodeWorkflowArchive(files));
}

function table(wf, release = '0.3.0-rc.3') {
  return {
    version: 1, release,
    lanes: [
      { name: 'alpha', kind: 'lane', hash: hashOf(join(wf, 'alpha'), ['workflow.yaml', 'steps/build.md']), contract: 2 },
      { name: 'keepalive', kind: 'schedule', hash: hashOf(join(wf, '_schedules', 'keepalive'), ['schedule.yaml']), contract: 1 },
      { name: 'nightly', kind: 'schedule', hash: hashOf(join(wf, '_schedules', 'nightly'), ['schedule.yaml']), contract: 1 },
    ],
    history: [],
  };
}

/** A fake registry: the market state, two identities, workflows by name; posts recorded. */
function fakeHub() {
  const st = { market: true, registry: true, workflows: new Map(), posts: [] };
  const users = { [ADMIN]: { id: 'usr_root', display_name: 'root', user_type: 'human', role: 'admin' }, [WRITER]: { id: 'usr_w', display_name: 'w', user_type: 'human', role: 'writer' } };
  const send = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (!st.registry) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('404 page not found\n'); }
      if (req.method === 'GET' && req.url === '/api/v1/market') return send(res, 200, { open: st.market });
      const me = users[(req.headers.authorization ?? '').replace(/^Bearer /, '')];
      if (me === undefined) return send(res, 401, { code: 'AUTH-401', detail: 'bad key' });
      if (req.method === 'GET' && req.url === '/api/v1/me') return send(res, 200, me);
      let m = /^\/api\/v1\/workflows\/([a-z0-9-]+)$/.exec(req.url);
      if (req.method === 'GET' && m) {
        const w = st.workflows.get(m[1]);
        if (!w) return send(res, 404, { code: 'CORE-404', detail: 'no such workflow' });
        return send(res, 200, { name: m[1], kind: w.kind, publisher_user_id: w.publisher, publisher_name: w.publisher, status: w.status, latest_version: w.versions.length, versions: w.versions.map((h, i) => ({ version: i + 1, content_hash: h })) });
      }
      m = /^\/api\/v1\/workflows\/([a-z0-9-]+)\/versions$/.exec(req.url);
      if (req.method === 'POST' && m) {
        const b = JSON.parse(raw);
        st.posts.push({ name: m[1], base: b.base, kind: b.kind, contract: b.contract, built_against: b.built_against });
        const got = 'sha256:' + createHash('sha256').update(Buffer.from(b.archive, 'base64')).digest('hex');
        if (got !== b.content_hash) return send(res, 400, { code: 'CORE-400', detail: 'hash', extra: { reason: 'WORKFLOW_HASH_MISMATCH' } });
        const w = st.workflows.get(m[1]);
        if (b.base === 0) {
          if (w) return send(res, 409, { code: 'CORE-409', detail: 'taken', extra: { reason: 'WORKFLOW_NAME_TAKEN' } });
          st.workflows.set(m[1], { kind: b.kind ?? 'lane', publisher: me.id, status: 'active', versions: [b.content_hash] });
          return send(res, 201, { name: m[1], version: 1, content_hash: b.content_hash });
        }
        if (!w || b.base !== w.versions.length) return send(res, 409, { code: 'CORE-409', detail: 'stale', extra: { reason: 'WORKFLOW_BASE_STALE' } });
        w.versions.push(b.content_hash);
        return send(res, 201, { name: m[1], version: w.versions.length, content_hash: b.content_hash });
      }
      send(res, 404, { code: 'CORE-404', detail: 'route' });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ st, server, origin: `http://127.0.0.1:${server.address().port}` })));
}

function run(args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [lanes, ...args], { env: {}, timeout: 30_000 }, (err, stdout, stderr) => {
      resolve({ rc: err ? (err.code ?? 1) : 0, out: stdout + stderr });
    });
  });
}

async function setup(t, key = ADMIN) {
  const dir = mkdtempSync(join(tmpdir(), 'lanes-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wf = makeTree(dir, 'v1');
  const official = join(dir, 'official.json');
  writeFileSync(official, JSON.stringify(table(wf)));
  const keyFile = join(dir, 'key');
  writeFileSync(keyFile, key + '\n');
  chmodSync(keyFile, 0o600);
  const hub = await fakeHub();
  t.after(() => hub.server.close());
  const args = (...extra) => ['--official', official, '--workflows', wf, '--codec', codecPath, '--hub', hub.origin, '--key-file', keyFile, '--report', join(dir, 'report.json'), '--schedules', 'nightly', ...extra];
  return { dir, wf, official, keyFile, hub, args };
}

test('an empty registry: every entry published as v1 with its kind; a rerun publishes nothing', { timeout: 60_000 }, async (t) => {
  const s = await setup(t);
  let r = await run(s.args());
  assert.equal(r.rc, 0, r.out);
  assert.deepEqual(s.hub.st.posts, [
    { name: 'alpha', base: 0, kind: 'lane', contract: 2, built_against: '0.3.0-rc.3' },
    { name: 'nightly', base: 0, kind: 'schedule', contract: 1, built_against: '0.3.0-rc.3' },
  ]);
  assert.match(r.out, /完成：发布 2 条/);
  assert.match(r.out, /随主机发布、不进市场的定时任务：keepalive/);
  assert.doesNotMatch(r.out, new RegExp(ADMIN));
  r = await run(s.args());
  assert.equal(r.rc, 0, r.out);
  assert.equal(s.hub.st.posts.length, 2, 'the rerun posted');
  assert.match(r.out, /没有要发布的/);
  const report = JSON.parse(readFileSync(join(s.dir, 'report.json'), 'utf8'));
  assert.deepEqual(report.actions.map((a) => a.action), ['skip', 'skip']);
});

test('a changed lane goes out as the next version on --base <newest>; an older hash is skipped', { timeout: 60_000 }, async (t) => {
  const s = await setup(t);
  assert.equal((await run(s.args())).rc, 0);
  const v1 = table(s.wf).lanes[0].hash;
  makeTree(s.dir, 'v2');
  writeFileSync(s.official, JSON.stringify(table(s.wf)));
  let r = await run(s.args());
  assert.equal(r.rc, 0, r.out);
  assert.deepEqual(s.hub.st.posts.slice(2), [{ name: 'alpha', base: 1, kind: undefined, contract: 2, built_against: '0.3.0-rc.3' }]);
  // back to v1's content (a rollback's table): v1 is there, nothing is posted
  makeTree(s.dir, 'v1');
  writeFileSync(s.official, JSON.stringify(table(s.wf)));
  assert.equal(table(s.wf).lanes[0].hash, v1);
  r = await run(s.args());
  assert.equal(r.rc, 0, r.out);
  assert.equal(s.hub.st.posts.length, 3);
  assert.match(r.out, /已发布为 v1（最新是 v2）/);
});

test('the market closed: nothing is written, the step says an admin opens it', { timeout: 60_000 }, async (t) => {
  const s = await setup(t);
  s.hub.st.market = false;
  const r = await run(s.args());
  assert.equal(r.rc, 1);
  assert.equal(s.hub.st.posts.length, 0);
  assert.match(r.out, /市场没有打开/);
  assert.match(r.out, /admin 打开市场/);
});

test('an AIHub without the registry: blocked, upgrade it first', { timeout: 60_000 }, async (t) => {
  const s = await setup(t);
  s.hub.st.registry = false;
  const r = await run(s.args());
  assert.equal(r.rc, 1);
  assert.match(r.out, /没有工作流注册表/);
});

test('a writer key, another publisher, a deleted name, a kind mismatch: all listed, nothing written', { timeout: 60_000 }, async (t) => {
  const s = await setup(t, WRITER);
  s.hub.st.workflows.set('alpha', { kind: 'lane', publisher: 'usr_other', status: 'active', versions: ['sha256:' + '1'.repeat(64)] });
  s.hub.st.workflows.set('nightly', { kind: 'lane', publisher: 'usr_w', status: 'active', versions: ['sha256:' + '2'.repeat(64)] });
  let r = await run(s.args());
  assert.equal(r.rc, 1);
  assert.equal(s.hub.st.posts.length, 0);
  assert.match(r.out, /human admin/);
  assert.match(r.out, /只有原发布者能加版本/);
  assert.match(r.out, /同名不同类/);
  s.hub.st.workflows.set('nightly', { kind: 'schedule', publisher: 'usr_w', status: 'deleted', versions: ['sha256:' + '2'.repeat(64)] });
  r = await run(s.args());
  assert.match(r.out, /已删除/);
  assert.equal(s.hub.st.posts.length, 0);
});

test('a --schedules name the table does not carry is refused', { timeout: 60_000 }, async (t) => {
  const s = await setup(t);
  const args = s.args();
  args[args.indexOf('nightly')] = 'nightly,nosuch';
  const r = await run(args);
  assert.equal(r.rc, 1);
  assert.match(r.out, /nosuch 不在官方表的定时任务里/);
  assert.equal(s.hub.st.posts.length, 0);
});

test('a dry run plans against the registry and writes nothing', { timeout: 60_000 }, async (t) => {
  const s = await setup(t);
  const r = await run(s.args('--dry-run'));
  assert.equal(r.rc, 0, r.out);
  assert.equal(s.hub.st.posts.length, 0);
  assert.match(r.out, /要发布 2 条/);
});

test('a table whose hash is not the directory\'s, and a key file others may read, stop before any request', { timeout: 60_000 }, async (t) => {
  const s = await setup(t);
  const bad = table(s.wf);
  bad.lanes[0].hash = 'sha256:' + '3'.repeat(64);
  writeFileSync(s.official, JSON.stringify(bad));
  let r = await run(s.args());
  assert.equal(r.rc, 1);
  assert.match(r.out, /不是官方表的/);
  writeFileSync(s.official, JSON.stringify(table(s.wf)));
  chmodSync(s.keyFile, 0o644);
  r = await run(s.args());
  assert.equal(r.rc, 1);
  assert.match(r.out, /chmod 600/);
  assert.equal(s.hub.st.posts.length, 0);
});
