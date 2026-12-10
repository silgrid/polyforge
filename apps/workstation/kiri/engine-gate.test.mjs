// carries: internal/bootloader/gate.go (`bootloader engine-gate`)
// The engine gate with a fake kiri (a Node script on the gate's fixed PATH, by its absolute shebang): its command line,
// its one request, the installed engine it runs and nothing else, its fixed environment and data places, one engine at
// a time, the engine's end with its connection's, and the gate's own stop. The system paths live under a temporary
// --root.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { bootloaderBinary } from '../boot/test/build.mjs';

const bootloader = bootloaderBinary();

const fakeKiri = String.raw`#!${process.execPath}
const { appendFileSync, readFileSync, rmSync } = require('node:fs');
const { createServer } = require('node:http');
const { dirname, join } = require('node:path');
const containers = dirname(process.env.HOME);
let mode = {};
try { mode = JSON.parse(readFileSync(join(containers, 'fake.json'), 'utf8')); } catch {}
const log = entry => appendFileSync(join(containers, 'events.jsonl'), JSON.stringify({ pid: process.pid, ...entry }) + '\n');
log({ event: 'start', args: process.argv.slice(2), cwd: process.cwd(), env: process.env, pgid: Number(readFileSync('/proc/self/stat', 'utf8').split(') ')[1].split(' ')[2]) });
if (mode.crash !== undefined) process.exit(mode.crash);
const socket = process.env.KIRI_SOCKET;
process.on('SIGTERM', () => {
  log({ event: 'term' });
  if (mode.ignoreTerm) return;
  rmSync(socket, { force: true });
  process.exit(0);
});
rmSync(socket, { force: true });
createServer((req, res) => res.end(req.url === '/_ping' ? 'OK' : '')).listen(socket, () => process.stdout.write('engine ready version=fake\n'));
`;

async function setup(t, { gid = process.getgid() } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'engine-gate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  await mkdir(join(root, 'etc'), { recursive: true });
  await writeFile(join(root, 'etc/group'), `other:x:${gid + 1}:\nstation:x:${gid}:\n`);
  return { root, state, containers: join(state, 'containers') };
}

async function install(containers, version = '0.3.0') {
  const dir = join(containers, 'bin', version);
  await mkdir(dir, { recursive: true });
  for (const name of ['kiri', 'kiri-init']) {
    await writeFile(join(dir, name), name === 'kiri' ? fakeKiri : '#!/bin/sh\n');
    await chmod(join(dir, name), 0o755);
  }
  return dir;
}

/** The gate as enter-station.sh starts it, but with --root; close() is its SIGTERM, resolved once it exited. */
async function gate(t, setup, { stopMs } = {}) {
  const paths = { socket: join(setup.root, 'run/polyforge/engine.sock'), engineSocket: join(setup.root, 'run/kiri/docker.sock') };
  const child = spawn(bootloader, ['engine-gate', '--state', setup.state, '--owner', `${process.getuid()}:${process.getgid()}`,
    '--root', setup.root], { stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, ...(stopMs && { PF_GATE_TEST_STOP_MS: String(stopMs) }) } });
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  for (let i = 0; i < 100 && !existsSync(paths.socket); i++) await delay(50);
  const close = () => { child.kill('SIGTERM'); return exited; };
  t.after(() => { child.kill('SIGKILL'); });
  return { paths, close };
}

/** One connection: sends `line`, collects the answers; end() half-closes, destroy() drops it. */
function connect(socket, line) {
  const connection = createConnection(socket);
  const answers = [];
  let rest = '';
  const waiters = [];
  const closed = new Promise(resolve => connection.once('close', resolve));
  connection.on('data', chunk => {
    rest += chunk;
    for (let end = rest.indexOf('\n'); end >= 0; end = rest.indexOf('\n')) {
      answers.push(JSON.parse(rest.slice(0, end)));
      rest = rest.slice(end + 1);
      for (const waiter of waiters.splice(0)) waiter();
    }
  });
  connection.on('error', () => {});
  if (line !== undefined) connection.write(line);
  return {
    connection, answers, closed,
    async until(test, ms = 5000) {
      const deadline = Date.now() + ms;
      while (!answers.some(test)) {
        if (Date.now() > deadline) throw new Error(`no answer: ${JSON.stringify(answers)}`);
        await Promise.race([new Promise(resolve => waiters.push(resolve)), delay(50)]);
      }
      return answers.find(test);
    },
  };
}

const ping = socket => new Promise(resolve => request({ socketPath: socket, path: '/_ping' }, res => {
  let body = '';
  res.on('data', chunk => { body += chunk; }).once('end', () => resolve(body));
}).once('error', () => resolve(null)).end());

const events = async containers => (await readFile(join(containers, 'events.jsonl'), 'utf8').catch(() => ''))
  .split('\n').filter(Boolean).map(line => JSON.parse(line));

test('the command line is --state, --owner and (tests only) --root; the request is exactly {"run":"<x.y.z>"}', { timeout: 20_000 }, async t => {
  for (const argv of [[], ['--state', 's', '--owner', '0:0'], ['--state', '/s'], ['--state', '/s', '--owner', 'node'],
    ['--state', '/s', '--owner', '0:0', '--env', 'X=1'], ['--state', '/s', '--state', '/t', '--owner', '0:0'],
    ['--state', '/s', '--owner', '0:0', '--root', 'r']]) {
    const r = spawnSync(bootloader, ['engine-gate', ...argv], { encoding: 'utf8' });
    assert.deepEqual([r.status, r.stderr.trim()], [2, 'usage: bootloader engine-gate --state DIR --owner UID:GID [--root DIR]'], JSON.stringify(argv));
  }
  const s = await setup(t);
  const served = await gate(t, s);
  const answer = async line => {
    const run = connect(served.paths.socket, line);
    await run.closed;
    return run.answers;
  };
  for (const version of ['0.3.0', '10.0.123456']) assert.deepEqual(await answer(`{"run":"${version}"}\n`), [{ error: 'engine-not-installed' }], version);
  for (const line of ['{"run":"../0.3.0"}', '{"run":"0.3.0/.."}', '{"run":"0.3"}', '{"run":"01.2.3"}', '{"run":"0.3.0-rc1"}',
    '{"run":"0.3.0","env":{"PATH":"/tmp"}}', '{"run":"0.3.0","args":["--x"]}', '{"run":0}', '["0.3.0"]', 'null', 'run 0.3.0', '']) {
    assert.deepEqual(await answer(`${line}\n`), [{ error: 'request-invalid' }], line);
  }
});

test('a run starts the installed kiri as `daemon` with the fixed environment and data on the state volume, and stops with its connection',
  { timeout: 30_000 }, async t => {
    const s = await setup(t);
    const dir = await install(s.containers);
    const served = await gate(t, s);
    const info = await stat(served.paths.socket);
    assert.deepEqual([info.mode & 0o777, info.uid, info.gid], [0o600, process.getuid(), process.getgid()]);
    const run = connect(served.paths.socket, JSON.stringify({ run: '0.3.0' }) + '\n');
    const started = await run.until(answer => answer.started);
    await run.until(answer => answer.out?.includes('engine ready'));
    let answered;
    for (let i = 0; i < 50 && answered !== 'OK'; i++) { answered = await ping(served.paths.engineSocket); await delay(100); }
    assert.equal(answered, 'OK');
    const [start] = await events(s.containers);
    assert.equal(start.pid, started.started);
    assert.deepEqual(start.args, ['daemon']);
    assert.equal(start.cwd, join(s.containers, 'home'));
    // Its own process group (detached): a SIGKILL after stopMs takes what it started too.
    assert.equal(start.pgid, start.pid);
    assert.deepEqual(start.env, { PATH: `${dir}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
      HOME: join(s.containers, 'home'), LANG: 'C.UTF-8', KIRI_SOCKET: join(s.root, 'run/kiri/docker.sock'), KIRI_SOCKET_GROUP: 'station',
      ...Object.fromEntries(['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy']
        .filter(key => process.env[key]).map(key => [key, process.env[key]])) });
    for (const name of ['home', 'lib']) {
      const made = await lstat(join(s.containers, name));
      assert.deepEqual([made.isDirectory(), made.mode & 0o777, made.uid], [true, 0o700, process.getuid()], name);
    }
    assert.equal(await readlink(join(s.root, 'var/lib/kiri')), join(s.containers, 'lib'));
    assert.equal(await readlink(join(s.root, 'var/run/docker.sock')), join(s.root, 'run/kiri/docker.sock'));
    // One engine at a time.
    const second = connect(served.paths.socket, '{"run":"0.3.0"}\n');
    assert.deepEqual(await second.until(answer => answer.error), { error: 'engine-busy' });
    await second.closed;
    // The connection's end stops it: SIGTERM, its exit answered, then the end.
    run.connection.end();
    assert.deepEqual(await run.until(answer => answer.exit), { exit: { code: 0, signal: null } });
    await run.closed;
    assert.deepEqual((await events(s.containers)).map(entry => entry.event), ['start', 'term']);
    // The next run may start: the same links are kept.
    const again = connect(served.paths.socket, '{"run":"0.3.0"}\n');
    await again.until(answer => answer.out?.includes('engine ready'));
    again.connection.destroy();
    for (let i = 0; i < 50 && (await events(s.containers)).length < 4; i++) await delay(100);
    assert.deepEqual((await events(s.containers)).map(entry => entry.event), ['start', 'term', 'start', 'term']);
  });

test('the gate runs nothing but <state>/containers/bin/<version>/kiri: no symbolic link, no other path, no bad request',
  { timeout: 30_000 }, async t => {
    const s = await setup(t);
    const served = await gate(t, s);
    const answer = async line => {
      const run = connect(served.paths.socket, line);
      await run.closed;
      return run.answers;
    };
    for (const line of ['{"run":"../../x"}\n', '{"run":"0.3.0","env":{"X":"1"}}\n', 'garbage\n', `${'x'.repeat(300)}`]) {
      assert.deepEqual(await answer(line), [{ error: 'request-invalid' }], line.slice(0, 40));
    }
    assert.deepEqual(await answer('{"run":"0.3.0"}\n'), [{ error: 'engine-not-installed' }]);
    // kiri a link to a file elsewhere; the version directory a link; kiri-init missing; kiri not executable.
    const elsewhere = await install(join(s.root, 'elsewhere'));
    await mkdir(join(s.containers, 'bin', '1.0.0'), { recursive: true });
    await symlink(join(elsewhere, 'kiri'), join(s.containers, 'bin/1.0.0/kiri'));
    await writeFile(join(s.containers, 'bin/1.0.0/kiri-init'), '');
    await chmod(join(s.containers, 'bin/1.0.0/kiri-init'), 0o755);
    await symlink(elsewhere, join(s.containers, 'bin/2.0.0'));
    const missing = await install(s.containers, '3.0.0');
    await rm(join(missing, 'kiri-init'));
    const plain = await install(s.containers, '4.0.0');
    await chmod(join(plain, 'kiri'), 0o644);
    for (const version of ['1.0.0', '2.0.0', '3.0.0', '4.0.0']) {
      assert.deepEqual(await answer(`{"run":"${version}"}\n`), [{ error: 'engine-not-installed' }], version);
    }
    assert.deepEqual(await events(join(s.root, 'elsewhere')), []);
    // Kiri's layers must go to the volume: a directory already at /var/lib/kiri is not replaced.
    await install(s.containers, '5.0.0');
    await mkdir(join(s.root, 'var/lib/kiri'), { recursive: true });
    assert.deepEqual(await answer('{"run":"5.0.0"}\n'), [{ error: 'engine-data-invalid' }]);
  });

test('a crash is answered with its exit, a stuck engine is killed with its group, and the gate\'s stop ends the engine',
  { timeout: 30_000 }, async t => {
    const s = await setup(t);
    await install(s.containers);
    const served = await gate(t, s, { stopMs: 500 });
    await writeFile(join(s.containers, 'fake.json'), '{"crash":3}');
    const crashed = connect(served.paths.socket, '{"run":"0.3.0"}\n');
    assert.deepEqual(await crashed.until(answer => answer.exit), { exit: { code: 3, signal: null } });
    await crashed.closed;
    await writeFile(join(s.containers, 'fake.json'), '{"ignoreTerm":true}');
    const stuck = connect(served.paths.socket, '{"run":"0.3.0"}\n');
    await stuck.until(answer => answer.out?.includes('engine ready'));
    stuck.connection.end();
    assert.deepEqual(await stuck.until(answer => answer.exit), { exit: { code: null, signal: 'SIGKILL' } });
    await writeFile(join(s.containers, 'fake.json'), '{}');
    const last = connect(served.paths.socket, '{"run":"0.3.0"}\n');
    await last.until(answer => answer.out?.includes('engine ready'));
    await served.close();
    assert.deepEqual(await last.until(answer => answer.exit), { exit: { code: 0, signal: null } });
    assert.deepEqual((await events(s.containers)).map(entry => entry.event), ['start', 'start', 'term', 'start', 'term']);
  });
