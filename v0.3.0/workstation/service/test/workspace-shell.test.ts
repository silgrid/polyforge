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
import { maxStreamTerminals } from '../event-stream.ts';
import { maxWorkspaceShells } from '../workspace-shell.ts';

const skip = process.platform !== 'linux' || !existsSync('/usr/bin/python3') || !existsSync('/bin/bash');
const options = { skip, timeout: 14_000 };
const start = { cols: 78, rows: 23 };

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
  async function post(path: string, data: unknown, cookie?: string, origin = station.origin) {
    return fetch(station.origin + path, { method: 'POST', headers: {
      'content-type': 'application/json', origin, ...(cookie ? { cookie } : {}),
    }, body: JSON.stringify(data), signal: AbortSignal.timeout(8_000) });
  }
  async function login() {
    const response = await post('/api/web-auth', { password: fixturePassword });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie')!.split(';')[0];
  }
  const sessionId = (session = 's1') => station.ids.get(session) ?? session;
  /** A page's event stream: every terminal of these tests runs on one of its own. */
  async function page(cookie: string) {
    const controller = new AbortController();
    const response = await fetch(`${station.origin}/api/stream`, { headers: { cookie }, signal: controller.signal });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffered = '';
    async function next(): Promise<Record<string, unknown> | undefined> {
      while (true) {
        const split = buffered.indexOf('\n\n');
        if (split >= 0) {
          const frame = JSON.parse(buffered.slice(6, split));
          buffered = buffered.slice(split + 2);
          if (frame.type !== 'heartbeat') return frame;
          continue;
        }
        const part = await reader.read();
        if (part.done) return;
        buffered += decoder.decode(part.value, { stream: true });
      }
    }
    const { id } = (await next())!;
    const shell = (data: Record<string, unknown>, as = cookie) => post(`/api/stream/${id}/shell`, { channel: 'terminal', ...data }, as);
    return { id, next, shell, abort: () => controller.abort() };
  }
  /** An open request in the stored session's directory, or in HOME for null. */
  const opening = (session: string | null = 's1') => ({ type: 'open', ...(session !== null && { session: sessionId(session) }), ...start });
  async function open(cookie: string, session: string | null = 's1', waitForSlot = false) {
    const stream = await page(cookie);
    let response = await stream.shell(opening(session));
    for (let i = 0; waitForSlot && response.status === 429 && i < 60; i++) {
      await response.body?.cancel();
      await new Promise(resolve => setTimeout(resolve, 25));
      response = await stream.shell(opening(session));
    }
    assert.equal(response.status, 200, response.ok ? '' : await response.text());
    const outputDecoder = new StringDecoder('utf8');
    let output = '';
    /** The terminal channel's next event; undefined when the stream ended. */
    async function next(): Promise<Record<string, unknown> | undefined> {
      const frame = await stream.next();
      if (!frame) return;
      assert.equal(frame.channel, 'terminal');
      return frame.end === true ? { end: true } : frame.event as Record<string, unknown>;
    }
    assert.deepEqual(await next(), { type: 'ready' });
    const input = async (data: string) => { assert.equal((await stream.shell({ type: 'input', data })).status, 200); };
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
    return { input, until, next, exit, stream, cookie, abort: stream.abort };
  }
  return { ...station, cwd, second, home, post, login, page, open, opening, sessionId };
}

test('owner and Origin checks, stored cwd, and login and stream isolation', options, async t => {
  const f = await fixture(t);
  const owner = await f.login();
  const other = await f.login();
  const stream = await f.page(owner);
  const path = `/api/stream/${stream.id}/shell`;
  const body = { channel: 'probe', ...f.opening() };
  assert.equal((await f.post(path, body)).status, 401);
  assert.equal((await f.post(path, body, owner, 'http://different.invalid')).status, 403);
  // Another login cannot reach this page's stream.
  assert.equal((await f.post(path, body, other)).status, 404);
  assert.equal((await f.post(path, { ...body, session: 'missing' }, owner)).status, 404);
  for (const session of ['outside', 'link']) assert.equal((await f.post(path, { ...body, ...f.opening(session) }, owner)).status, 403);
  assert.equal((await f.post(path, { ...body, cwd: f.second }, owner)).status, 400);
  assert.equal((await f.post(`${path}?cwd=/`, body, owner)).status, 400);
  const terminal = await f.open(owner);
  const sibling = await f.open(owner, 's2');
  // A login may run several terminals for one session, also from another page.
  assert.equal((await f.post(path, body, owner)).status, 200);
  assert.equal((await terminal.stream.shell({ type: 'input', data: 'x' }, other)).status, 404);
  assert.equal((await f.post(`/api/stream/${terminal.stream.id}/shell`, { channel: 'unknown', type: 'input', data: 'x' }, owner)).status, 404);
  await terminal.input('pwd\r');
  await sibling.input('pwd\r');
  assert.ok((await terminal.until(/\r\n(\/[^\r\n]*\/one)\r\n/))[1] === f.cwd);
  assert.ok((await sibling.until(/\r\n(\/[^\r\n]*\/two)\r\n/))[1] === f.second);
});

test('a terminal starts in HOME unless the page names a session; deleting the session leaves it running', options, async t => {
  const f = await fixture(t);
  const owner = await f.login();
  const stream = await f.page(owner);
  for (const session of [7, null, '']) {
    assert.equal((await stream.shell({ ...f.opening(null), session })).status, typeof session === 'string' ? 404 : 400);
  }
  const home = await f.open(owner, null);
  const session = await f.open(owner, 's2');
  await home.input('pwd\r');
  await session.input('pwd\r');
  assert.equal((await home.until(/\r\n(\/[^\r\n]*)\r\n/))[1], f.home);
  assert.equal((await session.until(/\r\n(\/[^\r\n]*\/two)\r\n/))[1], f.second);
  // Deleting the unused sessions leaves both terminals running, also the one in a deleted session's directory.
  for (const label of ['s1', 's2']) {
    const removed = await fetch(`${f.origin}/api/sessions/${f.sessionId(label)}`, {
      method: 'DELETE', headers: { cookie: owner, origin: f.origin } });
    assert.equal(removed.status, 200, await removed.text());
  }
  await home.input("printf 'HOME_%s\\n' ALIVE\r");
  await session.input("printf 'SESSION_%s\\n' ALIVE\r");
  await home.until(/\r\nHOME_ALIVE\r\n/);
  await session.until(/\r\nSESSION_ALIVE\r\n/);
});

test(`one stream runs at most ${maxStreamTerminals} terminals, several for one session; a closed one frees its place`, options, async t => {
  const f = await fixture(t);
  const owner = await f.login();
  const stream = await f.page(owner);
  for (let i = 0; i < maxStreamTerminals; i++) {
    const response = await stream.shell({ channel: `t${i}`, ...f.opening(i % 2 ? 's1' : null) });
    assert.equal(response.status, 200, await response.text());
  }
  const extra = { channel: 'extra', ...f.opening(null) };
  const refused = await stream.shell(extra);
  assert.equal(refused.status, 429);
  assert.deepEqual(await refused.json(), { error: `每个窗口最多运行 ${maxStreamTerminals} 个终端。` });
  // Another page of the same login has its own places.
  assert.equal((await (await f.page(owner)).shell(extra)).status, 200);
  assert.equal((await f.post(`/api/stream/${stream.id}/close`, { channel: 't0' }, owner)).status, 200);
  assert.equal((await stream.shell(extra)).status, 200);
});

test('a confirmed update closes every login\'s terminals, so the maintenance lease is no longer busy', options, async t => {
  const f = await fixture(t);
  const owner = await f.login();
  const other = await f.login();
  const terminals = (method = 'GET', cookie = owner) => fetch(`${f.origin}/api/workstation/terminals`, {
    method, headers: { cookie, origin: f.origin } });
  assert.deepEqual(await (await terminals()).json(), { running: 0 });
  const first = await f.open(owner, null);
  const second = await f.open(other, 's2');
  await first.input(job);
  const [, pid] = await first.until(/JOB=(\d+)\r\n/);
  assert.deepEqual(await (await terminals('GET', other)).json(), { running: 2 });
  assert.equal((await terminals('POST')).status, 405);
  assert.equal((await fetch(`${f.origin}/api/workstation/terminals?all=1`, { headers: { cookie: owner } })).status, 400);
  assert.equal((await fetch(`${f.origin}/api/workstation/terminals`, { method: 'DELETE' })).status, 401);
  // A running terminal keeps the update's maintenance lease busy.
  assert.equal((await f.post('/api/workstation/maintenance', { action: 'enter' }, owner)).status, 409);
  const closed = await terminals('DELETE');
  assert.equal(closed.status, 200);
  assert.deepEqual(await closed.json(), { ok: true, closed: 2 });
  // Their jobs end with them.
  assert.equal(await gone(pid), true);
  for (const terminal of [first, second]) assert.deepEqual(await terminal.exit(), { type: 'exit', code: null, reason: 'update' });
  assert.deepEqual(await (await terminals()).json(), { running: 0 });
  const lease = await f.post('/api/workstation/maintenance', { action: 'enter' }, owner);
  assert.equal(lease.status, 200, await lease.text());
  // During the update no terminal starts and no close is admitted (both are writes); the count still answers.
  assert.equal((await (await f.page(other)).shell(f.opening(null))).status, 409);
  assert.equal((await terminals('DELETE', other)).status, 409);
  assert.deepEqual(await (await terminals()).json(), { running: 0 });
});

test('interactive PTY resizes, handles Ctrl-C and starts without service credentials', options, async t => {
  const f = await fixture(t);
  const owner = await f.login();
  const names = ['PF_STATION_PASSWORD', 'ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR', 'PI_CODING_AGENT_DIR', 'OPENAI_API_KEY', 'SSH_AUTH_SOCK'];
  // pf's configuration reaches the terminal as it reaches the service's own pf calls (pf-run.ts), so `pf --profile` finds
  // the host's Cells there.
  const pf = { XDG_CONFIG_HOME: `${f.home}/.config-fixture`, POLYFORGE_DATA_DIR: `${f.home}/.pf-data-fixture`,
    PF_DAEMON_SOCKET: '/run/polyforge/fixture.sock' };
  const original = [...names, ...Object.keys(pf)].map(name => process.env[name]);
  names.forEach(name => { process.env[name] = 'synthetic-fixture-secret'; });
  Object.assign(process.env, pf);
  let terminal: Awaited<ReturnType<typeof f.open>>;
  try { terminal = await f.open(owner); }
  finally {
    [...names, ...Object.keys(pf)].forEach((name, i) => {
      if (original[i] === undefined) delete process.env[name];
      else process.env[name] = original[i];
    });
  }
  await terminal.input('test -t 0 && test -t 1 && stty size\r');
  await terminal.until(/\r\n23 78\r\n/);
  assert.equal((await terminal.stream.shell({ type: 'resize', cols: 100, rows: 31 })).status, 200);
  await terminal.input('stty size\r');
  await terminal.until(/\r\n31 100\r\n/);
  assert.equal((await terminal.stream.shell({ type: 'resize', cols: 600, rows: 31 })).status, 400);
  assert.equal((await terminal.stream.shell({ type: 'input', data: 'a'.repeat(16 * 1024 + 1) })).status, 413);
  await terminal.input('printf \'BEGIN\\n\'; env; printf \'END\\n\'\r');
  const [, environment] = await terminal.until(/\r\nBEGIN\r\n([\s\S]*?)\r\nEND\r\n/);
  for (const name of names) assert.doesNotMatch(environment, new RegExp(`^${name}=`, 'm'));
  assert.doesNotMatch(environment, /synthetic-fixture-secret/);
  assert.equal(environment.match(/^HOME=([^\r\n]+?)\r?$/m)?.[1], f.home);
  assert.equal(environment.match(/^PATH=([^\r\n]+?)\r?$/m)?.[1], `${f.home}/.local/bin:/usr/local/bin:/usr/bin:/bin`);
  assert.match(environment, /^HISTFILE=\/dev\/null\r?$/m);
  for (const [name, value] of Object.entries(pf)) assert.equal(environment.match(new RegExp(`^${name}=([^\\r\\n]+?)\\r?$`, 'm'))?.[1], value, name);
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

async function gone(pid: string) {
  for (let i = 0; i < 80 && existsSync(`/proc/${pid}`); i++) await new Promise(resolve => setTimeout(resolve, 25));
  return !existsSync(`/proc/${pid}`);
}

// $! would be the setsid wrapper, which exits at once; the job reports its own PID from its new session.
// It prints in the background, so the line may follow the next prompt on the same row.
const job = 'setsid sh -c \'printf "JOB=%s\\n" "$$"; exec sleep 60\' &\r';

test('closing the channel stops the terminal and its jobs; the channel is gone', options, async t => {
  const f = await fixture(t);
  const terminal = await f.open(await f.login());
  await terminal.input(job);
  const [, pid] = await terminal.until(/JOB=(\d+)\r\n/);
  assert.equal((await f.post(`/api/stream/${terminal.stream.id}/close`, { channel: 'terminal' }, await f.login())).status, 404);
  assert.ok(existsSync(`/proc/${pid}`));
  const cookie = terminal.cookie;
  assert.equal((await f.post(`/api/stream/${terminal.stream.id}/close`, { channel: 'terminal' }, cookie)).status, 200);
  assert.equal(await gone(pid), true);
  assert.equal((await terminal.stream.shell({ type: 'input', data: 'x' })).status, 404);
  // Closing is idempotent, and the session takes a new terminal on the same stream.
  assert.equal((await f.post(`/api/stream/${terminal.stream.id}/close`, { channel: 'terminal' }, cookie)).status, 200);
  assert.equal((await terminal.stream.shell(f.opening())).status, 200);
});

test('a closed stream, logout, station shutdown and the global cap clean up terminal jobs', options, async t => {
  const f = await fixture(t);
  const owner = await f.login();
  const other = await f.login();
  const terminals = await Promise.all(Array.from({ length: maxWorkspaceShells }, (_, i) => f.open(owner, `limit${i}`)));
  const extra = await f.page(other);
  const refused = await extra.shell(f.opening(`limit${maxWorkspaceShells}`));
  assert.equal(refused.status, 429);
  assert.deepEqual(await refused.json(), { error: `主机最多同时运行 ${maxWorkspaceShells} 个终端，请先关闭其他终端。` });
  const terminal = terminals[0];
  await terminal.input(job);
  const [, pid] = await terminal.until(/JOB=(\d+)\r\n/);
  assert.ok(existsSync(`/proc/${pid}`));
  // The page went away: its stream closed.
  terminal.abort();
  assert.equal(await gone(pid), true);
  assert.equal((await fetch(f.origin + '/api/web-auth', { method: 'DELETE', headers: { cookie: owner } })).status, 200);
  assert.equal((await terminals[1].stream.shell({ type: 'input', data: 'x' })).status, 401);
  // Logout ends the login's streams; their terminals stop without an exit event.
  for (const revoked of terminals.slice(1)) {
    for (let event; (event = await revoked.next());) assert.notEqual(event.type, 'exit');
  }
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
