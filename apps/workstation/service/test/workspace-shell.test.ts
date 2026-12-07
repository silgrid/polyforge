// carries: apps/workstation/service/workspace-shell.ts
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { StringDecoder } from 'node:string_decoder';
import { fixturePassword, serveWorkspaceShellFixture } from './fixtures/workspace-shell.ts';
import { maxStreamTerminals } from '../event-stream.ts';
import { detachedGraceMs, maxWorkspaceShells, terminalLifetimeMs, WorkspaceShell } from '../workspace-shell.ts';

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
  /** An open request in the stored session's directory, or in the workspace root for null. */
  const opening = (session: string | null = 's1') => ({ type: 'open', ...(session !== null && { session: sessionId(session) }), ...start });
  /** `folder`: a folder below the session's directory to start in. */
  async function open(cookie: string, session: string | null = 's1', waitForSlot = false, folder?: string) {
    const stream = await page(cookie);
    const request = { ...opening(session), ...(folder !== undefined && { path: folder }) };
    let response = await stream.shell(request);
    for (let i = 0; waitForSlot && response.status === 429 && i < 60; i++) {
      await response.body?.cancel();
      await new Promise(resolve => setTimeout(resolve, 25));
      response = await stream.shell(request);
    }
    assert.equal(response.status, 200, response.ok ? '' : await response.text());
    return terminalOn(stream, cookie);
  }
  /** Attaches terminal `terminal` (its host id) on a new stream of `cookie`, asking for its output from byte `since`. */
  async function attach(cookie: string, terminal: string, since: number) {
    const stream = await page(cookie);
    const response = await stream.shell({ type: 'attach', terminal, since });
    assert.equal(response.status, 200, response.ok ? '' : await response.text());
    return terminalOn(stream, cookie);
  }
  /** The terminal channel of `stream`, once its `ready` arrived: `terminal` its host id, `received` the bytes so far. */
  async function terminalOn(stream: Awaited<ReturnType<typeof page>>, cookie: string) {
    const outputDecoder = new StringDecoder('utf8');
    let output = '';
    /** The terminal channel's next event; undefined when the stream ended. */
    async function next(): Promise<Record<string, unknown> | undefined> {
      const frame = await stream.next();
      if (!frame) return;
      assert.equal(frame.channel, 'terminal');
      return frame.end === true ? { end: true } : frame.event as Record<string, unknown>;
    }
    const ready = (await next())!;
    assert.equal(ready.type, 'ready');
    assert.match(String(ready.terminal), /^[a-f0-9-]{36}$/);
    assert.ok(Number.isSafeInteger(ready.offset) && (ready.offset as number) >= 0, JSON.stringify(ready));
    const handle = {
      terminal: ready.terminal as string, offset: ready.offset as number, received: ready.offset as number,
      input, until, next, exit, stream, cookie, abort: stream.abort,
      /** Everything received so far, decoded. */
      get output() { return output; },
    };
    async function input(data: string) { assert.equal((await stream.shell({ type: 'input', data })).status, 200); }
    async function until(pattern: RegExp) {
      while (true) {
        const match = output.replace(/\x1b\[\?2004[hl]/g, '').replaceAll('\r\n\r', '\r\n').match(pattern);
        if (match) return match;
        const event = await next().catch(error => { throw new Error(`Waiting for ${pattern}: ${JSON.stringify(output.slice(-500))}`, { cause: error }); });
        assert.ok(event, `Terminal ended before ${pattern}. Last output: ${output.slice(-500)}`);
        assert.notEqual(event.type, 'exit', JSON.stringify(event));
        if (event.type === 'output') {
          const bytes = Buffer.from(event.data as string, 'base64');
          handle.received += bytes.length;
          output += outputDecoder.write(bytes);
        }
      }
    }
    async function exit() {
      for (let event; (event = await next());) if (event.type === 'exit') return event;
    }
    return handle;
  }
  return { ...station, workspace, cwd, second, home, post, login, page, open, attach, opening, sessionId };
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

test('a terminal opens in a folder below the session directory, never through a symlink or outside it', options, async t => {
  const f = await fixture(t);
  const owner = await f.login();
  await mkdir(join(f.cwd, 'sub', 'inner'), { recursive: true });
  await writeFile(join(f.cwd, 'sub', 'file.txt'), '');
  await symlink(f.second, join(f.cwd, 'to-two'));
  const stream = await f.page(owner);
  const path = `/api/stream/${stream.id}/shell`;
  let probes = 0;
  const at = (folder: unknown, session: string | null = 's1') => f.post(path, { channel: `probe${++probes}`, ...f.opening(session), path: folder }, owner);
  for (const folder of ['../two', '/etc', 'sub/../..', '', 7]) assert.equal((await at(folder)).status, 400, String(folder));
  assert.equal((await at('sub', null)).status, 400);
  for (const folder of ['to-two', 'to-two/x', 'sub/file.txt', 'missing']) assert.equal((await at(folder)).status, 404, folder);
  const terminal = await f.open(owner, 's1', false, 'sub/inner');
  await terminal.input('pwd\r');
  assert.equal((await terminal.until(/\r\n(\/[^\r\n]*\/inner)\r\n/))[1], join(f.cwd, 'sub', 'inner'));
  terminal.abort();
  stream.abort();
});

test('a terminal starts in the workspace root unless the page names a session, HOME the service\'s; deleting the session leaves it running', options, async t => {
  const f = await fixture(t);
  const owner = await f.login();
  const stream = await f.page(owner);
  for (const session of [7, null, '']) {
    assert.equal((await stream.shell({ ...f.opening(null), session })).status, typeof session === 'string' ? 404 : 400);
  }
  const root = await f.open(owner, null);
  const session = await f.open(owner, 's2');
  await root.input('printf \'PWD=%s HOME=%s\\n\' "$PWD" "$HOME"\r');
  await session.input('pwd\r');
  assert.deepEqual((await root.until(/\r\nPWD=(\/[^\r\n ]*) HOME=([^\r\n]*)\r\n/)).slice(1), [f.workspace, f.home]);
  assert.equal((await session.until(/\r\n(\/[^\r\n]*\/two)\r\n/))[1], f.second);
  // Deleting the unused sessions leaves both terminals running, also the one in a deleted session's directory.
  for (const label of ['s1', 's2']) {
    const removed = await fetch(`${f.origin}/api/sessions/${f.sessionId(label)}`, {
      method: 'DELETE', headers: { cookie: owner, origin: f.origin } });
    assert.equal(removed.status, 200, await removed.text());
  }
  await root.input("printf 'ROOT_%s\\n' ALIVE\r");
  await session.input("printf 'SESSION_%s\\n' ALIVE\r");
  await root.until(/\r\nROOT_ALIVE\r\n/);
  await session.until(/\r\nSESSION_ALIVE\r\n/);
});

test('without its workspace root a terminal outside a session is refused (503) and none runs; with the root back one starts there', options, async t => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-shell-root-'));
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const previousHome = process.env.HOME;
  process.env.HOME = root;
  const shells = new WorkspaceShell(workspace, token => token === 'owner');
  t.after(async () => {
    await shells.close();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  let output = '';
  const sink = { send(event: Record<string, unknown>) {
    if (event.type === 'output') output += Buffer.from(event.data as string, 'base64').toString('utf8');
    return true;
  }, throttle() {}, end() {} };
  await rm(workspace, { recursive: true });
  assert.throws(() => shells.open(sink, 'owner', undefined, start),
    (error: Error & { status?: number }) => error.status === 503 && error.message === '工作空间根目录不可用，终端未启动。');
  // A symlink in its place is no root either.
  await mkdir(join(root, 'elsewhere'));
  await symlink(join(root, 'elsewhere'), workspace);
  assert.throws(() => shells.open(sink, 'owner', undefined, start), (error: Error & { status?: number }) => error.status === 503);
  assert.equal(shells.running, 0);
  await rm(workspace);
  await mkdir(workspace);
  const id = shells.open(sink, 'owner', undefined, start);
  shells.write(id, 'owner', { type: 'input', data: "printf 'PWD=%s\\n' \"$PWD\"\r" });
  for (let i = 0; i < 200 && !output.includes(`PWD=${workspace}\r\n`); i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(output.includes(`PWD=${workspace}\r\n`), JSON.stringify(output.slice(-300)));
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
  assert.deepEqual(await refused.json(), { error: `每个页面最多运行 ${maxStreamTerminals} 个终端。` });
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
  // pf's configuration reaches the terminal as it reaches the service's own pf calls (station-pf.ts), so `pf --profile` finds
  // the host's Cells there; so does a root host's IS_SANDBOX, for Claude Code's root check.
  const pf = { XDG_CONFIG_HOME: `${f.home}/.config-fixture`, POLYFORGE_DATA_DIR: `${f.home}/.pf-data-fixture`,
    PF_DAEMON_SOCKET: '/run/polyforge/fixture.sock', IS_SANDBOX: '1', MISE_DATA_DIR: `${f.home}/.mise-data-fixture` };
  // An image sets all four MISE_*_DIR (kiri/base/Containerfile); this test names one and leaves the others to HOME.
  const unset = ['MISE_CONFIG_DIR', 'MISE_CACHE_DIR', 'MISE_STATE_DIR', 'MISE_TRUSTED_CONFIG_PATHS'];
  const original = [...names, ...Object.keys(pf), ...unset].map(name => process.env[name]);
  names.forEach(name => { process.env[name] = 'synthetic-fixture-secret'; });
  Object.assign(process.env, pf);
  unset.forEach(name => { delete process.env[name]; });
  let terminal: Awaited<ReturnType<typeof f.open>>;
  try { terminal = await f.open(owner); }
  finally {
    [...names, ...Object.keys(pf), ...unset].forEach((name, i) => {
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
  // mise's shims come first (plan-v2 F11); mise finds its own directories, not under pf's XDG_CONFIG_HOME.
  assert.equal(environment.match(/^PATH=([^\r\n]+?)\r?$/m)?.[1],
    `${f.home}/.mise-data-fixture/shims:${f.home}/.local/bin:/usr/local/bin:/usr/bin:/bin`);
  for (const [name, value] of [['MISE_CONFIG_DIR', '.config/mise'], ['MISE_CACHE_DIR', '.cache/mise'], ['MISE_STATE_DIR', '.local/state/mise']]) {
    assert.equal(environment.match(new RegExp(`^${name}=([^\\r\\n]+?)\\r?$`, 'm'))?.[1], `${f.home}/${value}`, name);
  }
  // Colours: xterm's 24-bit palette is announced; ls and grep get dircolors' colours (the service's rcfile).
  assert.match(environment, /^COLORTERM=truecolor\r?$/m);
  // 端口 (PORTS): a server started here is named the terminal's (preview.ts sessionMarker).
  assert.match(environment, /^PF_STATION_SESSION=terminal\r?$/m);
  assert.match(environment, /^LS_COLORS=.+$/m);
  // mise trusts the workspaces' own .mise.toml: the workspace root, the directory the station serves.
  assert.equal(environment.match(/^MISE_TRUSTED_CONFIG_PATHS=([^\r\n]+?)\r?$/m)?.[1], f.workspace);
  for (const [name, value] of Object.entries(pf)) assert.equal(environment.match(new RegExp(`^${name}=([^\\r\\n]+?)\\r?$`, 'm'))?.[1], value, name);
  // `pf` in the terminal starts from Node's compile cache: the default Cell's, which the station's step agents use too.
  assert.equal(environment.match(/^NODE_COMPILE_CACHE=([^\r\n]+?)\r?$/m)?.[1], `${f.home}/.pf-data-fixture/cells/default/node-compile-cache`);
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

test('the terminal reads the owner\'s ~/.bashrc, keeps the service\'s PATH and mise variables, colours ls and grep, and keeps history in HOME', options, async t => {
  const f = await fixture(t);
  // The owner's rc moves PATH and mise's data and sets an alias and a prompt of its own: the alias and the prompt stay,
  // PATH and the mise variable the service passes go back to the service's values.
  const rc = 'export PATH=/owner-path:$PATH\nexport MISE_DATA_DIR=/owner-mise\nalias hello=\'printf "OWNER-%s\\n" ALIAS\'\n';
  await writeFile(join(f.home, '.bashrc'), rc);
  const previous = process.env.MISE_DATA_DIR;
  process.env.MISE_DATA_DIR = `${f.home}/.mise-data-fixture`;
  t.after(() => { if (previous === undefined) delete process.env.MISE_DATA_DIR; else process.env.MISE_DATA_DIR = previous; });
  const terminal = await f.open(await f.login());
  await terminal.input('hello; printf "P=%s|M=%s\\n" "$PATH" "$MISE_DATA_DIR"; alias ls grep; printf "H=%s\\n" "$HISTFILE"\r');
  await terminal.until(/\r\nOWNER-ALIAS\r\n/);
  const [, path, mise] = await terminal.until(/\r\nP=([^|\r\n]*)\|M=([^\r\n]*)\r\n/);
  assert.equal(path, `${f.home}/.mise-data-fixture/shims:${f.home}/.local/bin:/usr/local/bin:/usr/bin:/bin`);
  assert.equal(mise, `${f.home}/.mise-data-fixture`);
  await terminal.until(/alias ls='ls --color=auto'\r\nalias grep='grep --color=auto'\r\n/);
  await terminal.until(new RegExp(`\\r\\nH=${f.home.replaceAll('/', '\\/')}\\/\\.bash_history\\r\\n`));
  // The prompt is coloured and names the git branch in a repository.
  await terminal.input('git init -q -b pf-branch repo && cd repo\r');
  await terminal.until(/\x1b\[[0-9;]*m \(pf-branch\)/);
  await terminal.input(' printf "%s\\n" secret-not-kept\r');
  await terminal.until(/\r\nsecret-not-kept\r\n/);
  await terminal.input('printf "%s\\n" kept-in-history\rexit 0\r');
  assert.deepEqual(await terminal.exit(), { type: 'exit', code: 0, reason: 'exited' });
  // History is appended to ~/.bash_history (0600; a command starting with a space is left out); the owner's rc is untouched.
  const history = join(f.home, '.bash_history');
  assert.equal((await stat(history)).mode & 0o777, 0o600);
  const kept = await readFile(history, 'utf8');
  assert.match(kept, /kept-in-history/);
  assert.doesNotMatch(kept, /secret-not-kept/);
  assert.equal(await readFile(join(f.home, '.bashrc'), 'utf8'), rc);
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

test('the terminal runs the owner\'s mise toolchains through its shims, before the harness commands and system ones', options, async t => {
  const f = await fixture(t);
  for (const dir of [join(f.home, '.local', 'share', 'mise', 'shims'), join(f.home, '.local', 'bin')]) await mkdir(dir, { recursive: true });
  await writeFile(join(f.home, '.local', 'share', 'mise', 'shims', 'node'), '#!/bin/sh\nprintf "SHIM-%s\\n" NODE\n', { mode: 0o700 });
  await writeFile(join(f.home, '.local', 'bin', 'node'), '#!/bin/sh\nprintf "LOCAL-%s\\n" NODE\n', { mode: 0o700 });
  const previous = process.env.MISE_DATA_DIR;
  delete process.env.MISE_DATA_DIR;
  t.after(() => { if (previous !== undefined) process.env.MISE_DATA_DIR = previous; });
  const terminal = await f.open(await f.login());
  await terminal.input('node\r');
  await terminal.until(/\r\nSHIM-NODE\r\n/);
});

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

test('a detached terminal is kept 30 minutes for a page to attach it again (owner Q2, dev.30), on the desktop as on a phone', () => {
  assert.equal(detachedGraceMs, 30 * 60 * 1000);
});

test('a dropped stream only detaches; logout, station shutdown and the global cap clean up terminal jobs', options, async t => {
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
  // The page went away: its stream closed, the terminal waits for a page to attach it again, and still takes a place.
  terminal.abort();
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.ok(existsSync(`/proc/${pid}`));
  const detached = await extra.shell(f.opening(`limit${maxWorkspaceShells}`));
  assert.equal(detached.status, 429);
  assert.deepEqual(await detached.json(), { error: `主机最多同时运行 ${maxWorkspaceShells} 个终端，请先关闭其他终端。` +
    '其中 1 个已断开连接，30 分钟内没有页面接回会自动结束。' });
  assert.equal((await fetch(f.origin + '/api/web-auth', { method: 'DELETE', headers: { cookie: owner } })).status, 200);
  // Logout ends the login's terminals, the detached one too.
  assert.equal(await gone(pid), true);
  assert.equal((await terminals[1].stream.shell({ type: 'input', data: 'x' })).status, 401);
  // Logout ends the login's streams; their terminals stop without an exit event.
  for (const revoked of terminals.slice(1)) {
    for (let event; (event = await revoked.next());) assert.notEqual(event.type, 'exit');
  }
  const replacement = await f.open(other, 's1', true);
  await f.close();
  assert.deepEqual(await replacement.exit(), { type: 'exit', code: null, reason: 'shutdown' });
});

test('a dropped stream leaves the terminal running: a new stream attaches it, gets the output it missed, then live output', options, async t => {
  const f = await fixture(t);
  const owner = await f.login();
  const first = await f.open(owner, null);
  assert.equal(first.offset, 0);
  await first.input(job);
  const [, pid] = await first.until(/JOB=(\d+)\r\n/);
  await first.input("sleep 0.5; printf 'WHILE_%s\\n' AWAY\r");
  await first.until(/sleep 0\.5/);
  first.abort();
  await new Promise(resolve => setTimeout(resolve, 1_000));
  // The page asks for what follows the bytes it has: nothing is lost and nothing comes twice.
  const second = await f.attach(owner, first.terminal, first.received);
  assert.equal(second.terminal, first.terminal);
  assert.equal(second.offset, first.received);
  // The line break before it may be the last of the bytes the first stream had, or the first of the attached ones.
  await second.until(/(?:^|\r\n)WHILE_AWAY\r\n/);
  assert.doesNotMatch(second.output, /JOB=\d/);
  await second.input("printf 'BACK_%s\\n' AGAIN\r");
  await second.until(/\r\nBACK_AGAIN\r\n/);
  assert.ok(existsSync(`/proc/${pid}`));
  assert.equal((await first.stream.shell({ type: 'input', data: 'x' })).status, 404);

  // A reloaded page knows the terminal but none of its output: from byte 0 it gets the whole buffer. One page holds a
  // terminal at a time; the one it moved away from is told and its channel ends.
  const third = await f.attach(owner, first.terminal, 0);
  assert.equal(third.offset, 0);
  await third.until(/JOB=\d+\r\n[\s\S]*BACK_AGAIN\r\n/);
  let moved;
  do moved = await second.next(); while (moved?.type === 'output');
  assert.deepEqual(moved, { type: 'exit', code: null, reason: 'moved' });
  assert.deepEqual(await second.next(), { end: true });
  assert.equal((await second.stream.shell({ type: 'input', data: 'x' })).status, 404);
  await third.input("printf 'THIRD_%s\\n' PAGE\r");
  await third.until(/\r\nTHIRD_PAGE\r\n/);

  // Unknown terminals, another login's, and offsets the terminal never reached are refused.
  const probe = await f.page(owner);
  const other = await f.login();
  const unknown = await probe.shell({ type: 'attach', terminal: '00000000-0000-4000-8000-000000000000', since: 0 });
  assert.equal(unknown.status, 404);
  assert.equal(((await unknown.json()) as { code?: string }).code, 'terminal-gone');
  assert.equal((await (await f.page(other)).shell({ type: 'attach', terminal: third.terminal, since: 0 })).status, 404);
  for (const since of [-1, 1.5, '0', 1 << 30]) {
    assert.equal((await probe.shell({ type: 'attach', terminal: third.terminal, since })).status, 400, String(since));
  }
  assert.equal((await probe.shell({ type: 'attach', terminal: third.terminal, since: 0, cwd: '/' })).status, 400);

  // A page attaching again over a stream that only stalled moves the terminal to a new channel of the same stream: the
  // channel it leaves takes no second place among the stream's four.
  for (const channel of ['t1', 't2', 't3']) assert.equal((await third.stream.shell({ channel, ...f.opening(null) })).status, 200);
  assert.equal((await third.stream.shell({ channel: 'again', type: 'attach', terminal: third.terminal, since: third.received })).status, 200);
  assert.equal((await third.stream.shell({ channel: 'more', type: 'attach', terminal: third.terminal, since: 0 })).status, 200);

  // Closing a terminal the page no longer holds (its tab was closed while reconnecting) stops it at once, for its own
  // login only.
  third.abort();
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal((await f.post(`/api/stream/${probe.id}/close`, { channel: 'gone', terminal: third.terminal }, other)).status, 404);
  const foreign = await f.page(other);
  assert.equal((await f.post(`/api/stream/${foreign.id}/close`, { channel: 'gone', terminal: third.terminal }, other)).status, 200);
  assert.ok(existsSync(`/proc/${pid}`));
  assert.equal((await f.post(`/api/stream/${probe.id}/close`, { channel: 'gone', terminal: third.terminal }, owner)).status, 200);
  assert.equal(await gone(pid), true);
  assert.equal((await probe.shell({ type: 'attach', terminal: third.terminal, since: 0 })).status, 404);
});

test('a detached terminal is reaped when no page attached it in time; its replay keeps only the newest bytes', options, async t => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-shell-detach-'));
  const previousHome = process.env.HOME;
  process.env.HOME = root;
  const shells = new WorkspaceShell(root, token => token === 'owner', { detachedMs: 600, replayBytes: 64 * 1024 });
  t.after(async () => {
    await shells.close();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  const sink = () => {
    const events: Record<string, unknown>[] = [];
    let ended = 0;
    const text = () => Buffer.concat(events.filter(event => event.type === 'output')
      .map(event => Buffer.from(event.data as string, 'base64'))).toString('latin1');
    return { events, text, ended: () => ended,
      sink: { send(event: Record<string, unknown>) { events.push(event); return true; }, throttle() {}, end() { ended++; } } };
  };
  async function until(probe: () => boolean, label: string) {
    for (let i = 0; i < 200 && !probe(); i++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.ok(probe(), label);
  }
  const first = sink();
  const id = shells.open(first.sink, 'owner', undefined, start);
  assert.deepEqual(first.events[0], { type: 'ready', terminal: id, offset: 0 });
  shells.write(id, 'owner', { type: 'input', data: job });
  await until(() => /JOB=\d+\r\n/.test(first.text()), 'job started');
  const pid = /JOB=(\d+)\r\n/.exec(first.text())![1];
  // 300 kB while no page holds it: the buffer keeps the newest 64 KiB.
  shells.write(id, 'owner', { type: 'input', data: "head -c 300000 /dev/zero | tr '\\0' x; printf '\\nTAIL_%s\\n' END\r" });
  shells.detach(id, first.sink);
  assert.equal(shells.running, 1);
  await new Promise(resolve => setTimeout(resolve, 350));
  const second = sink();
  shells.attach(second.sink, 'owner', id, 0);
  const ready = second.events[0];
  assert.equal(ready.type, 'ready');
  assert.ok((ready.offset as number) > 300_000 - 64 * 1024, JSON.stringify(ready));
  await until(() => second.text().includes('TAIL_END'), 'replay holds the tail');
  assert.ok(second.text().length <= 64 * 1024 + 4096, String(second.text().length));
  // Detached again, it is reaped after the grace period, with its jobs; nothing can attach it any more.
  shells.detach(id, second.sink);
  shells.detach(id, first.sink);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(shells.running, 1);
  assert.ok(existsSync(`/proc/${pid}`));
  await until(() => shells.running === 0, 'reaped');
  assert.equal(await gone(pid), true);
  assert.throws(() => shells.attach(sink().sink, 'owner', id, 0), (error: Error & { status?: number }) => error.status === 404);
});

/** A WorkspaceShell of its own, `limits` as given, and a page channel that takes every event at once. */
async function directShells(t: TestContext, limits: ConstructorParameters<typeof WorkspaceShell>[2]) {
  const root = await mkdtemp(join(tmpdir(), 'workspace-shell-direct-'));
  const previousHome = process.env.HOME;
  process.env.HOME = root;
  const shells = new WorkspaceShell(root, token => token === 'owner', limits);
  t.after(async () => {
    await shells.close();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  let bytes = 0;
  let tail = '';
  const events: Record<string, unknown>[] = [];
  const sink = { send(event: Record<string, unknown>) {
    if (event.type === 'output') {
      const data = Buffer.from(event.data as string, 'base64');
      bytes += data.length;
      tail = (tail + data.toString('latin1')).slice(-200);
    } else events.push(event);
    return true;
  }, throttle() {}, end() {} };
  const until = async (probe: () => boolean, label: string, tries = 400) => {
    for (let i = 0; i < tries && !probe(); i++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.ok(probe(), label);
  };
  return { shells, sink, events, until, bytes: () => bytes, tail: () => tail };
}

test('a terminal\'s output has no total cap (owner ruling): a long build that prints more than 8 MiB keeps running', options, async t => {
  const d = await directShells(t, {});
  const id = d.shells.open(d.sink, 'owner', undefined, start);
  d.shells.write(id, 'owner', { type: 'input', data: "head -c 9000000 /dev/zero | tr '\\0' x; printf '\\nDONE_%s\\n' OK\r" });
  await d.until(() => d.tail().includes('DONE_OK'), `9 MB printed (${d.bytes()} bytes so far)`, 800);
  assert.ok(d.bytes() > 9_000_000, String(d.bytes()));
  assert.equal(d.shells.running, 1);
  assert.deepEqual(d.events.filter(event => event.type === 'exit'), []);
});

test('a terminal runs for at most 12 hours (owner ruling), then ends with reason timeout', options, async t => {
  assert.equal(terminalLifetimeMs, 12 * 60 * 60 * 1000);
  const d = await directShells(t, { lifetimeMs: 300 });
  d.shells.open(d.sink, 'owner', undefined, start);
  await d.until(() => d.events.some(event => event.type === 'exit'), 'ended at its lifetime');
  assert.deepEqual(d.events.find(event => event.type === 'exit'), { type: 'exit', code: null, reason: 'timeout' });
});
