import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { configFile } from '@polyforge/settings';
import { fakeStation } from '../verbs-step/station.ts';
import { runPf } from './helpers.ts';

async function configured(socket: string) {
  const root = dirname(socket);
  const path = join(root, 'config.toml');
  const file = configFile(path);
  await file.update('host', { socket }, file.read('host'));
  for (const hub of ['default', 'blue']) {
    const key = { hub };
    await file.update(key, { server: `https://${hub}.invalid`, user_id: `user-${hub}`, api_key: 'test-only' }, file.read(key));
  }
  const ws = { workspace: root };
  await file.update(ws, { name: 'demo', project: { app: { hub: 'blue' }, other: { hub: 'default' } } }, file.read(ws));
  return { path, file, ws };
}

test('one config routes the index and the selected project to the same socket and attributes origin to its hub user', async t => {
  const st = await fakeStation(req => ({ body: req.url === '/profiles' ? JSON.stringify({ index: [
    { profile: 'default', workspace: dirname(st.sock), projects: ['other'] },
    { profile: 'blue', workspace: dirname(st.sock), projects: ['app'] },
  ] }) : '{}' }));
  t.after(() => st.close());
  const { path } = await configured(st.sock);
  const r = await runPf(['--config', path, 'resume', 'app#1'], {}, { cwd: dirname(st.sock) });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(st.seen.length, 2);
  assert.equal(st.seen[0]!.url, '/profiles');
  assert.equal(st.seen[0]!.headers['x-pf-profile'], undefined);
  const sent = st.seen[1]!;
  assert.equal(sent.headers['x-pf-profile'], 'blue');
  assert.equal(sent.headers.authorization, undefined);
  assert.deepEqual(JSON.parse(sent.body), { origin: { owner: 'user-blue' } });
  assert.ok(!JSON.stringify([st.seen, r]).includes('test-only'));
});

test('project policy errors reach the station while a broken hub mapping refuses before dispatch', async t => {
  const st = await fakeStation(() => ({ status: 414, body: '{"code":"DAEMON-414","detail":"bad project policy"}' }));
  t.after(() => st.close());
  const { path, file, ws } = await configured(st.sock);
  await file.update(ws, { project: { app: { hub: 'blue', models: ['pi:valid'] } } }, file.read(ws));
  const original = readFileSync(path, 'utf8');
  const invoke = () => runPf(['--json', '--config', path, '--profile', 'blue', 'resume', 'app#1'], {});
  writeFileSync(path, original.replace('pi:valid', 'invalid'));
  assert.throws(() => file.read(), /models/);
  const policy = await invoke();
  assert.equal(policy.code, 1);
  assert.deepEqual(JSON.parse(policy.stderr), { code: 'DAEMON-414', detail: 'bad project policy' });
  assert.equal(st.seen[0]!.headers['x-pf-profile'], 'blue');
  writeFileSync(path, original.replace(/hub\s*=\s*"blue"/, 'hub = "missing"'));
  const mapping = await invoke();
  assert.equal(mapping.code, 1);
  assert.match(mapping.stderr, /unknown hub/);
  assert.equal(st.seen.length, 1);
});

test('explicit socket, hub and nominal user override their environment and configured values', async t => {
  const st = await fakeStation(() => ({ body: '{}' }));
  t.after(() => st.close());
  const { path, file } = await configured(st.sock);
  await file.update('host', { socket: st.sock + '.unused' }, file.read('host'));
  const base = ['--config', path];
  const env = { PF_DAEMON_SOCKET: st.sock, PF_PROFILE: 'blue', PF_USER_ID: 'env-user' };
  const a = await runPf([...base, 'resume', 'wi_1'], env);
  const b = await runPf([...base, '--profile', 'default', '--user', 'flag-user', '--socket', st.sock, 'resume', 'wi_1'],
    { ...env, PF_DAEMON_SOCKET: st.sock + '.unused' });
  assert.equal(a.code, 0, a.stderr);
  assert.equal(b.code, 0, b.stderr);
  assert.deepEqual(st.seen.map(req => [req.headers['x-pf-profile'], JSON.parse(req.body).origin.owner]),
    [['blue', 'env-user'], ['default', 'flag-user']]);
});

test('placement is scoped to the selected hub; missing connections and connection overrides send no requests', async t => {
  const st = await fakeStation(() => ({ body: '{}' }));
  t.after(() => st.close());
  const { path } = await configured(st.sock);
  const invoke = (flags: string[], env = {}) => runPf(['--config', path, ...flags, 'file', 'create', '--project', 'other', '--goal', 'demo'], env);
  assert.match((await invoke(['--profile', 'blue'])).stderr, /mapped here: app/);
  assert.match((await invoke(['--profile', 'absent'])).stderr, /DAEMON-404: .*absent/);
  for (const name of ['server', 'api-key']) {
    const r = await invoke([`--${name}`, 'unused']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /refused: .*nothing was sent/);
    assert.doesNotMatch(r.stderr, /unused/);
  }
  const inherited = await invoke([], { PF_SERVER: 'unused', PF_API_KEY: 'unused' });
  assert.match(inherited.stderr, /PF_SERVER, PF_API_KEY refused/);
  assert.doesNotMatch(inherited.stderr, /unused/);
  assert.deepEqual(st.seen, []);
});

test('only local listing can use disk when the index is down, and it ignores disabled workspaces', async t => {
  const st = await fakeStation(() => ({ status: 503, body: '{"code":"DAEMON-503","detail":"offline"}' }));
  t.after(() => st.close());
  const { path, ws, file } = await configured(st.sock);
  const invoke = (...args: string[]) => runPf(['--json', '--config', path, ...args], {}, { cwd: ws.workspace });
  const routed = await invoke('resume', 'app#1');
  assert.equal(routed.code, 1);
  assert.equal(JSON.parse(routed.stderr).code, 'DAEMON-410');
  assert.deepEqual(st.seen.map(req => req.url), ['/profiles']);
  const list = async () => {
    const r = await invoke('workflows', 'list', '--cwd', ws.workspace);
    assert.equal(r.code, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  assert.deepEqual((await list()).projects.sort(), ['app', 'other']);
  await file.update(ws, { disabled: true }, file.read(ws));
  assert.deepEqual((await list()).projects ?? [], []);
});
