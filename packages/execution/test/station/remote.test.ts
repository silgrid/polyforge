import { execFileSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { connected } from './connected.ts';

const T = { timeout: 30_000 };
const steps = [{ id: 'align', run: 'tool:sync' }, { id: 'send', run: 'tool:publish' }, { id: 'land', run: 'tool:merge' }];

async function silentPort(t: TestContext) {
  const sockets: Socket[] = [];
  const server = createServer(socket => { sockets.push(socket.on('error', () => {})); });
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  return (server.address() as AddressInfo).port;
}

function shortLimits(t: TestContext) {
  const { timeout } = AbortSignal, timer = globalThis.setTimeout;
  const short = (ms?: number) => ms === 60_000 ? 1_000 : ms;
  t.mock.method(AbortSignal, 'timeout', (ms: number) => timeout.call(AbortSignal, short(ms)!));
  t.mock.method(globalThis, 'setTimeout', ((fn: () => void, ms?: number, ...args: []) => timer(fn, short(ms), ...args)) as typeof setTimeout);
}

async function ticket(t: TestContext) {
  const { root, connection, ticket } = await connected(t, {
    getWorkItem: async (id: string) => ({ id, project: 'demo', status: 'running' }),
    getWorkItemRaw: async () => Buffer.from('{}'),
    async sessionVerify() { return { matches: true, status: 'running' }; },
    async listWorkItems() { return []; },
    async writeAttrs() {},
    async acquireLease() { return { status: 'granted', key: 'app', token: 'fixture' }; },
    async renewLease() {}, async releaseLease() {}, async lookupLease() { return null; },
  });
  const wi = 'wi1', capsule = await ticket(wi), repo = join(capsule, 'repos', 'app'), origin = join(root, 'origin.git'), bin = join(root, 'bin');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  const program = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'clone', '-q', origin, repo);
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'base');
  git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  const base = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'switch', '-q', '-c', 'work');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'work');
  writeFileSync(join(capsule, 'work-item.goal'), 'goal');
  writeFileSync(join(capsule, '.gitignore'), '/repos/\n');
  git(join(root, 'remote', `${wi}.git`), 'config', 'receive.shallowUpdate', 'true');
  mkdirSync(bin);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => { process.env.PATH = path; });
  await connection.guard.open(wi, { project: 'demo', repos: [{ name: 'app', dir: repo, branch: 'work', target: 'main', base }],
    lane_pin: { source: 'factory', name: 'lane', version: 0, hash: 'x' }, header: { lane: 'lane', steps } } as never, {});
  const call = (tool: 'sync' | 'publish' | 'merge') => connection.tools.call({ kind: 'user' }, `/run/${tool}`, { wi }) as Promise<{ status: string }>;
  const failed = async (tool: Parameters<typeof call>[0], why: RegExp) => {
    await assert.rejects(call(tool), why);
    const { change } = connection.guard.ledger(wi).at(-1)!;
    assert.ok(change.kind === 'tool.done' && change.tool === tool);
    assert.match(String(change.cause), why);
    assert.equal(connection.guard.get(wi).awaiting, 'butler');
  };
  return { root, connection, wi, repo, origin, git, program, realGit, call, failed };
}

const holding = (text: string) => execFileSync('ps', ['-eo', 'args'], { encoding: 'utf8' }).split('\n').filter(line => line.includes(text));

async function appears(file: string) {
  for (const end = Date.now() + 10_000; !existsSync(file); await sleep(20)) assert.ok(Date.now() < end, file);
}

test('a sync whose remote never answers ends with what it waited for, and works once the remote is back', T, async t => {
  const { repo, origin, git, call, failed } = await ticket(t);
  const port = await silentPort(t);
  shortLimits(t);
  git(repo, 'remote', 'set-url', 'origin', `https://127.0.0.1:${port}/app.git`);
  await failed('sync', /仓库 app 查远端时对方没有回应，等了 \d+ 秒，已停下，可以重跑（git ls-remote）$/);
  assert.deepEqual(holding(`127.0.0.1:${port}`), []);
  git(repo, 'remote', 'set-url', 'origin', origin);
  assert.equal((await call('sync')).status, 'ff');
});

test('a fetch or push without data is ended by git itself, and publishing again runs the push hook', T, async t => {
  const { root, repo, origin, git, program, realGit, call, failed } = await ticket(t);
  const port = await silentPort(t), hooked = join(root, 'hooked');
  program('git', `case " $* " in *" ls-remote origin refs/heads/main "*) echo main; exit;; *" ls-remote "*) exit;; esac
for a; do shift; [ "$a" = http.lowSpeedTime=60 ] && a=http.lowSpeedTime=1; set -- "$@" "$a"; done
exec '${realGit}' "$@"`);
  program('gh', `[ "$2" = list ] && echo '[]' || echo pr`);
  writeFileSync(join(repo, '.git/hooks/pre-push'), `#!/bin/sh\ntouch '${hooked}'\n`, { mode: 0o755 });
  git(repo, 'remote', 'set-url', 'origin', `http://127.0.0.1:${port}/app.git`);
  await failed('sync', /仓库 app 拉代码时对方没有回应，等了 \d+ 秒，已停下，可以重跑（git fetch）：.*too slow/s);
  await failed('publish', /仓库 app 推送时对方没有回应，等了 \d+ 秒，已停下，可以重跑（git push）：.*too slow/s);
  assert.deepEqual(holding(`127.0.0.1:${port}`), []);
  git(repo, 'remote', 'set-url', 'origin', origin);
  assert.equal((await call('publish')).status, 'published');
  assert.ok(existsSync(hooked));
  assert.equal(git(origin, 'rev-parse', 'work'), git(repo, 'rev-parse', 'HEAD'));
});

test('a gh that never answers ends with its children', T, async t => {
  const { root, program, failed } = await ticket(t);
  const held = join(root, 'held');
  program('gh', `tail -f /dev/null '${held}' & wait`);
  writeFileSync(held, '');
  shortLimits(t);
  await failed('publish', /仓库 app 访问 GitHub 时对方没有回应，等了 \d+ 秒，已停下，可以重跑（gh pr list）$/);
  assert.deepEqual(holding(held), []);
});

test('stopping the host ends a publish at once, with its children', T, async t => {
  const { root, connection, program, call } = await ticket(t);
  const held = join(root, 'held');
  program('gh', `tail -f /dev/null '${held}' & touch '${held}'; wait`);
  const publishing = assert.rejects(call('publish'));
  await appears(held);
  const at = Date.now();
  await Promise.all([connection.stop(), publishing]);
  assert.ok(Date.now() - at < 5_000, `${Date.now() - at} ms`);
  assert.deepEqual(holding(held), []);
});

test('a merge that cannot read the pull request says so on the ticket, a refused one leaves the ticket alone', T, async t => {
  const { connection, wi, program, call, failed } = await ticket(t);
  program('gh', 'echo "error connecting to api.github.com" >&2; exit 1');
  await failed('merge', /仓库 app 访问 GitHub 失败（gh pr list）：error connecting to api\.github\.com/);
  program('gh', `echo '[]'`);
  const before = connection.guard.ledger(wi).length;
  await assert.rejects(call('merge'), /没有验证过/);
  assert.equal(connection.guard.ledger(wi).length, before);
});

test('ssh gives up on a silent server, and a push keeps the ssh command the user set', T, async t => {
  const { root, repo, git, program, failed } = await ticket(t);
  const asked = join(root, 'asked'), own = join(root, 'own');
  program('ssh', `echo "$*" >> '${asked}'; exit 1`);
  program('own-ssh', `touch '${own}'; exit 1`);
  program('gh', `echo '[]'`);
  git(repo, 'remote', 'set-url', 'origin', 'ssh://example.invalid/app.git');
  await failed('sync', /查远端失败/);
  await failed('publish', /查远端失败/);
  assert.equal(readFileSync(asked, 'utf8').split('\n').filter(line => /ConnectTimeout=30 .*ServerAliveInterval=15 .*ServerAliveCountMax=4/.test(line)).length, 2);
  git(repo, 'config', 'core.sshCommand', 'own-ssh');
  await failed('publish', /查远端失败/);
  assert.ok(existsSync(own));
});
