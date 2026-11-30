// carries: v0.3.0/workstation/service/workspace-shell.ts
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { StringDecoder } from 'node:string_decoder';
import { fixturePassword, serveWorkspaceShellFixture } from './fixtures/workspace-shell.ts';
import { maxWorkspaceShells } from '../workspace-shell.ts';

const skip = process.platform !== 'linux' || !existsSync('/usr/bin/python3') || !existsSync('/bin/bash');
const options = { skip, timeout: 14_000 };
const start = { cols: 78, rows: 23 };
const shellPath = (session = 's1') => `/api/sessions/${session}/shell`;

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'workspace-shell-test-'));
  const workspace = join(root, 'workspace');
  const cwd = join(workspace, 'one');
  const second = join(workspace, 'two');
  const outside = join(root, 'outside');
  const link = join(workspace, 'escape');
  // The terminal HOME is the service's own HOME (on the state volume in the image).
  const home = join(root, 'home');
  for (const path of [cwd, second, outside, home]) await mkdir(path, { recursive: true });
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  await symlink(outside, link);
  const station = await serveWorkspaceShellFixture(root, workspace, new Map([
    ['s1', cwd], ['s2', second], ['outside', outside], ['link', link],
    ...Array.from({ length: maxWorkspaceShells + 1 }, (_, i) => [`limit${i}`, cwd] as const),
  ]));
  t.after(async () => { await station.close(); await rm(root, { recursive: true, force: true }); });
  async function post(path: string, data: unknown, cookie?: string, signal?: AbortSignal, origin = station.origin) {
    return fetch(station.origin + path, { method: 'POST', headers: {
      'content-type': 'application/json', origin, ...(cookie ? { cookie } : {}),
    }, body: JSON.stringify(data), signal: signal ?? AbortSignal.timeout(8_000) });
  }
  async function login() {
    const response = await post('/api/web-auth', { password: fixturePassword });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie')!.split(';')[0];
  }
  const pathFor = (session = 's1') => shellPath(station.ids.get(session) ?? session);
  async function open(cookie: string, session = 's1', waitForSlot = false) {
    const controller = new AbortController();
    const endpoint = pathFor(session);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
    let response = await post(endpoint, start, cookie, signal);
    for (let i = 0; waitForSlot && response.status === 429 && i < 60; i++) {
      await response.body?.cancel();
      await new Promise(resolve => setTimeout(resolve, 25));
      response = await post(endpoint, start, cookie, signal);
    }
    assert.equal(response.status, 200, response.ok ? '' : await response.text());
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const outputDecoder = new StringDecoder('utf8');
    let buffered = '';
    let output = '';
    async function next(): Promise<Record<string, unknown> | undefined> {
      while (true) {
        const split = buffered.indexOf('\n\n');
        if (split >= 0) {
          const event = JSON.parse(buffered.slice(6, split));
          buffered = buffered.slice(split + 2);
          return event;
        }
        const part = await reader.read();
        if (part.done) return;
        buffered += decoder.decode(part.value, { stream: true });
      }
    }
    const ready = await next();
    assert.equal(ready?.type, 'ready');
    const path = `${endpoint}/${ready?.id}`;
    const input = async (data: string) => { assert.equal((await post(path, { type: 'input', data }, cookie)).status, 200); };
    async function until(pattern: RegExp) {
      while (true) {
        const match = output.replace(/\x1b\[\?2004[hl]/g, '').replaceAll('\r\n\r', '\r\n').match(pattern);
        if (match) return match;
        const event = await next().catch(error => { throw new Error(`Waiting for ${pattern}: ${JSON.stringify(output.slice(-500))}`, { cause: error }); });
        assert.ok(event, `Terminal ended before ${pattern}. Last output: ${output.slice(-500)}`);
        assert.notEqual(event.type, 'exit', JSON.stringify(event));
        if (event.type === 'output') output += outputDecoder.write(Buffer.from(event.data as string, 'base64'));
      }
    }
    async function exit() {
      for (let event; (event = await next());) if (event.type === 'exit') return event;
    }
    return { input, until, path, next, exit, abort: () => controller.abort() };
  }
  return { ...station, cwd, second, home, post, login, open, pathFor };
}

test('owner and Origin checks, stored cwd, and token and session isolation', options, async t => {
  const f = await fixture(t);
  const owner = await f.login();
  const other = await f.login();
  assert.equal((await f.post(f.pathFor(), start)).status, 401);
  assert.equal((await f.post(f.pathFor(), start, owner, undefined, 'http://different.invalid')).status, 403);
  assert.equal((await f.post(f.pathFor('missing'), start, owner)).status, 404);
  for (const session of ['outside', 'link']) assert.equal((await f.post(f.pathFor(session), start, owner)).status, 403);
  assert.equal((await f.post(f.pathFor(), { ...start, cwd: f.second }, owner)).status, 400);
  assert.equal((await f.post(`${f.pathFor()}?cwd=/`, start, owner)).status, 400);
  const terminal = await f.open(owner);
  const sibling = await f.open(owner, 's2');
  assert.equal((await f.post(f.pathFor(), start, owner)).status, 409);
  assert.equal((await f.post(terminal.path, { type: 'input', data: 'x' }, other)).status, 404);
  assert.equal((await f.post(terminal.path.replace(f.pathFor(), f.pathFor('s2')), { type: 'input', data: 'x' }, owner)).status, 404);
  await terminal.input('pwd\r');
  await sibling.input('pwd\r');
  assert.ok((await terminal.until(/\r\n(\/[^\r\n]*\/one)\r\n/))[1] === f.cwd);
  assert.ok((await sibling.until(/\r\n(\/[^\r\n]*\/two)\r\n/))[1] === f.second);
});

test('interactive PTY resizes, handles Ctrl-C and starts without service credentials', options, async t => {
  const f = await fixture(t);
  const owner = await f.login();
  const names = ['PF_STATION_PASSWORD', 'ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR', 'PI_CODING_AGENT_DIR', 'OPENAI_API_KEY', 'SSH_AUTH_SOCK'];
  const original = names.map(name => process.env[name]);
  names.forEach(name => { process.env[name] = 'synthetic-fixture-secret'; });
  let terminal: Awaited<ReturnType<typeof f.open>>;
  try { terminal = await f.open(owner); }
  finally {
    names.forEach((name, i) => {
      if (original[i] === undefined) delete process.env[name];
      else process.env[name] = original[i];
    });
  }
  await terminal.input('test -t 0 && test -t 1 && stty size\r');
  await terminal.until(/\r\n23 78\r\n/);
  assert.equal((await f.post(terminal.path, { type: 'resize', cols: 100, rows: 31 }, owner)).status, 200);
  await terminal.input('stty size\r');
  await terminal.until(/\r\n31 100\r\n/);
  assert.equal((await f.post(terminal.path, { type: 'resize', cols: 600, rows: 31 }, owner)).status, 400);
  assert.equal((await f.post(terminal.path, { type: 'input', data: 'a'.repeat(16 * 1024 + 1) }, owner)).status, 413);
  await terminal.input('printf \'BEGIN\\n\'; env; printf \'END\\n\'\r');
  const [, environment] = await terminal.until(/\r\nBEGIN\r\n([\s\S]*?)\r\nEND\r\n/);
  for (const name of names) assert.doesNotMatch(environment, new RegExp(`^${name}=`, 'm'));
  assert.doesNotMatch(environment, /synthetic-fixture-secret/);
  assert.equal(environment.match(/^HOME=([^\r\n]+?)\r?$/m)?.[1], f.home);
  assert.equal(environment.match(/^PATH=([^\r\n]+?)\r?$/m)?.[1], `${f.home}/.local/bin:/usr/local/bin:/usr/bin:/bin`);
  assert.match(environment, /^HISTFILE=\/dev\/null\r?$/m);
  // Bash prints a builtin's output before it hands the terminal to the next job, so a Ctrl-C sent on that output
  // can reach Bash instead of sleep. The job prints the marker itself once it owns the terminal.
  await terminal.input('sh -c \'printf "FORE%s\\n" GROUND; exec sleep 30\'\r');
  await terminal.until(/\r\nFOREGROUND\r\n/);
  await terminal.input('\x03');
  await terminal.until(/\^C\r\n/);
  await terminal.input('printf \'%s\\n\' 已中断\r');
  await terminal.until(/\r\n已中断\r\n/);
  await terminal.input('exit 7\r');
  assert.deepEqual(await terminal.exit(), { type: 'exit', code: 7, reason: 'exited' });
  assert.ok(existsSync(f.home));
});

test('terminals share the service HOME, so dotfiles persist from one terminal to the next', options, async t => {
  const f = await fixture(t);
  const owner = await f.login();
  const first = await f.open(owner);
  await first.input('printf kept > ~/.pf-shell-marker; exit 0\r');
  assert.deepEqual(await first.exit(), { type: 'exit', code: 0, reason: 'exited' });
  const second = await f.open(owner, 's2', true);
  await second.input('cat ~/.pf-shell-marker; printf "|%s\\n" "$HOME"\r');
  await second.until(new RegExp(`\\r\\nkept\\|${f.home.replaceAll('/', '\\/')}\\r\\n`));
});

test('the terminal runs the harness commands the workstation installs in ~/.local/bin before system ones', options, async t => {
  const f = await fixture(t);
  await mkdir(join(f.home, '.local', 'bin'), { recursive: true });
  await writeFile(join(f.home, '.local', 'bin', 'pi'), '#!/bin/sh\nprintf "LOCAL-%s\\n" PI\n', { mode: 0o700 });
  const terminal = await f.open(await f.login());
  await terminal.input('pi\r');
  await terminal.until(/\r\nLOCAL-PI\r\n/);
});

test('abort, logout, station shutdown and the global cap clean up terminal jobs', options, async t => {
  const f = await fixture(t);
  const owner = await f.login();
  const other = await f.login();
  const terminals = await Promise.all(Array.from({ length: maxWorkspaceShells }, (_, i) => f.open(owner, `limit${i}`)));
  assert.equal((await f.post(f.pathFor(`limit${maxWorkspaceShells}`), start, other)).status, 429);
  const terminal = terminals[0];
  // $! would be the setsid wrapper, which exits at once; the job reports its own PID from its new session.
  // It prints in the background, so the line may follow the next prompt on the same row.
  await terminal.input('setsid sh -c \'printf "JOB=%s\\n" "$$"; exec sleep 60\' &\r');
  const [, pid] = await terminal.until(/JOB=(\d+)\r\n/);
  assert.ok(existsSync(`/proc/${pid}`));
  terminal.abort();
  for (let i = 0; i < 80 && existsSync(`/proc/${pid}`); i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(existsSync(`/proc/${pid}`), false);
  assert.equal((await fetch(f.origin + '/api/web-auth', { method: 'DELETE', headers: { cookie: owner } })).status, 200);
  assert.equal((await f.post(f.pathFor(), start, owner)).status, 401);
  for (const revoked of terminals.slice(1)) await assert.rejects(async () => { while (await revoked.next()) { /* drain */ } });
  const replacement = await f.open(other, 's1', true);
  await f.close();
  assert.deepEqual(await replacement.exit(), { type: 'exit', code: null, reason: 'shutdown' });
});

test('terminal output is capped', options, async t => {
  const f = await fixture(t);
  const terminal = await f.open(await f.login());
  await terminal.input('head -c 10000000 /dev/zero\r');
  assert.deepEqual(await terminal.exit(), { type: 'exit', code: null, reason: 'output-limit' });
});
