import { execFileSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { startGitHTTP } from '../../../../conformance/test/git-http.ts';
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

async function ticket(t: TestContext, names = ['app']) {
  const { root, connection, ticket } = await connected(t, {
    getWorkItem: async (id: string) => ({ id, project: 'demo', status: 'running' }),
    getWorkItemRaw: async () => Buffer.from('{}'),
    async sessionVerify() { return { matches: true, status: 'running' }; },
    async listWorkItems() { return []; },
    async writeAttrs() {},
    async acquireLease() { return { status: 'granted', key: 'app', token: 'fixture' }; },
    async renewLease() {}, async releaseLease() {}, async lookupLease() { return null; },
  });
  const wi = 'wi1', capsule = await ticket(wi), bin = join(root, 'bin');
  const repoOf = (name: string) => join(capsule, 'repos', name), originOf = (name: string) => join(root, `${name}.git`);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  const program = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const repos = names.map(name => {
    const dir = repoOf(name);
    git(root, 'init', '-q', '--bare', '-b', 'main', originOf(name));
    git(root, 'clone', '-q', originOf(name), dir);
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'base');
    git(dir, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    const base = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'switch', '-q', '-c', 'work');
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'work');
    return { name, dir, branch: 'work', target: 'main', base };
  });
  writeFileSync(join(capsule, 'work-item.goal'), 'goal');
  writeFileSync(join(capsule, '.gitignore'), '/repos/\n');
  git(join(root, 'remote', `${wi}.git`), 'config', 'receive.shallowUpdate', 'true');
  mkdirSync(bin);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => { process.env.PATH = path; });
  await connection.guard.open(wi, { project: 'demo', repos,
    lane_pin: { source: 'factory', name: 'lane', version: 0, hash: 'x' }, header: { lane: 'lane', steps } } as never, {});
  const github = (more = '', first = '') => program('gh', `at='${root}'/$(basename "$PWD"); echo "$1 $2" >> $at.calls
${first}
g() { '${realGit}' -c user.name=fixture -c user.email=fixture@example.invalid -C $at.git "$@"; }
pr() { printf '[{"number":1,"url":"pr","state":"%s","headRefOid":"%s"%s}]' "$1" $(g rev-parse work) "$2" > $at.json; }
case "$1 $2" in
'pr list') [ -f $at.json ] && cat $at.json || echo '[]';;
'pr create') pr OPEN; echo pr;;
'pr merge') c=$(g commit-tree -p main -p work -m merge 'work^{tree}'); g update-ref refs/heads/main $c; pr MERGED ",\\"mergeCommit\\":{\\"oid\\":\\"$c\\"}";;
*) echo '[]';;
esac
${more}`);
  const asked = (name = 'app') => readFileSync(join(root, `${name}.calls`), 'utf8').trim().split('\n');
  const prove = () => writeFileSync(join(capsule, 'evidence.jsonl'), JSON.stringify({ id: 'proof', step: 'align', round: 1, session: 's', argv: ['check'], cwd: capsule, exit: 0,
    heads: Object.fromEntries(repos.map(({ name, dir }) => [name, { head: git(dir, 'rev-parse', 'HEAD'), clean: true }])) }) + '\n');
  const call = (tool: 'sync' | 'publish' | 'merge') => connection.tools.call({ kind: 'user' }, `/run/${tool}`, { wi }) as Promise<{ status: string; repos: { name: string; status: string; commit?: string; cleanup?: string }[] }>;
  const failed = async (tool: Parameters<typeof call>[0], why: RegExp) => {
    await assert.rejects(call(tool), why);
    const { change } = connection.guard.ledger(wi).at(-1)!;
    assert.ok(change.kind === 'tool.done' && change.tool === tool);
    assert.match(String(change.cause), why);
    assert.ok(String(change.cause).length < 9_000);
    assert.equal(connection.guard.get(wi).awaiting, 'butler');
  };
  return { root, connection, wi, repo: repoOf('app'), origin: originOf('app'), originOf, git, program, realGit, github, asked, prove, call, failed };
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

test('a fetch or push that stops halfway is ended by git itself; a push whose answer was lost is not sent again', T, async t => {
  const { root, repo, origin, originOf, git, program, realGit, github, asked, call, failed } = await ticket(t);
  const hooked = join(root, 'hooked');
  let half = true;
  const { host } = new URL(await startGitHTTP(t, root, () => half));
  git(origin, 'config', 'http.receivepack', 'true');
  program('git', `for a; do shift; [ "$a" = http.lowSpeedTime=60 ] && a=http.lowSpeedTime=3; set -- "$@" "$a"; done
exec '${realGit}' "$@"`);
  github();
  writeFileSync(join(repo, '.git/hooks/pre-push'), `#!/bin/sh\necho pushed >> '${hooked}'\n`, { mode: 0o755 });
  git(root, 'clone', '-q', origin, join(root, 'other'));
  git(join(root, 'other'), 'commit', '-q', '--allow-empty', '-m', 'newer');
  git(join(root, 'other'), 'push', '-q', 'origin', 'HEAD:main');
  git(repo, 'remote', 'set-url', 'origin', `http://wi_http:http-push-secret@${host}/app.git`);
  await failed('sync', /仓库 app 拉代码时对方没有回应，等了 \d+ 秒，已停下，可以重跑（git fetch）：.*too slow/s);
  assert.deepEqual(holding(host), []);
  half = false;
  assert.equal((await call('sync')).status, 'merged');
  half = true;
  await failed('publish', /仓库 app 推送时对方没有回应，等了 \d+ 秒，已停下，可以重跑（git push）：.*too slow/s);
  assert.deepEqual(holding(host), []);
  assert.equal(git(originOf('app'), 'rev-parse', 'work'), git(repo, 'rev-parse', 'HEAD'));
  half = false;
  assert.equal((await call('publish')).status, 'published');
  assert.equal(readFileSync(hooked, 'utf8'), 'pushed\n');
  assert.equal(asked().filter(line => line === 'pr create').length, 1);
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

test('stopping the host ends a publish at once, with children that ignore the signal', T, async t => {
  const { root, connection, program, call } = await ticket(t);
  const held = join(root, 'held');
  program('gh', `(trap '' TERM; exec tail -f /dev/null '${held}') > /dev/null 2>&1 & sleep 0.2; touch '${held}'; wait`);
  const publishing = assert.rejects(call('publish'));
  await appears(held);
  t.after(() => { try { execFileSync('pkill', ['-KILL', '-f', held]); } catch {} });
  const at = Date.now();
  await Promise.all([connection.stop(), publishing]);
  assert.ok(Date.now() - at < 5_000, `${Date.now() - at} ms`);
  await sleep(100);
  assert.deepEqual(holding(held), []);
});

test('stopping the host does not wait for the ssh setting to be read', T, async t => {
  const { root, connection, program, realGit, github, call } = await ticket(t);
  const reading = join(root, 'reading');
  github();
  program('git', `case "$*" in *"--get core.sshCommand") touch '${reading}'; exec sleep 9;; esac; exec '${realGit}' "$@"`);
  const publishing = assert.rejects(call('publish'));
  await appears(reading);
  const at = Date.now();
  await Promise.all([connection.stop(), publishing]);
  assert.ok(Date.now() - at < 3_000, `${Date.now() - at} ms`);
});

test('a hook that refuses the push is no silent remote, and one that writes without end is stopped', T, async t => {
  const { repo, github, call, failed } = await ticket(t);
  const hook = (body: string) => writeFileSync(join(repo, '.git/hooks/pre-push'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  github();
  hook('echo "validation failed in tests/timeout.spec.ts" >&2; exit 1');
  await failed('publish', /仓库 app 推送失败（git push）：validation failed in tests\/timeout\.spec\.ts/);
  hook('yes 还在检查 | head -c 1200000 >&2; exit 1');
  await failed('publish', /仓库 app 推送失败（git push）：输出超过 1 MiB，已停下/);
  rmSync(join(repo, '.git/hooks/pre-push'));
  github('', 'printf %650000s >&2; printf %650000s');
  assert.equal((await call('publish')).status, 'published');
});

test('a merge that cannot read the pull request says so on the ticket and runs again as it is; a refused one leaves the ticket alone', T, async t => {
  const { connection, wi, git, origin, github, asked, prove, call, failed } = await ticket(t);
  github();
  await call('sync');
  await call('publish');
  const before = connection.guard.ledger(wi).length;
  await assert.rejects(call('merge'), /没有验证过/);
  assert.equal(connection.guard.ledger(wi).length, before);
  prove();
  const reads = asked().filter(line => line === 'pr list').length;
  for (const nth of [1, 4]) {
    github('', `[ "$1 $2" = "pr list" ] && [ $(grep -c 'pr list' $at.calls) = ${reads + nth} ] && { echo "error connecting to api.github.com" >&2; exit 1; }`);
    await failed('merge', /仓库 app 访问 GitHub 失败（gh pr list）：error connecting to api\.github\.com/);
  }
  const { status, repos } = await call('merge');
  assert.deepEqual([status, repos[0]!.commit], ['merged', git(origin, 'rev-parse', 'main')]);
});

test('a merge whose answer was lost is found by the next run, which merges and records the rest too', T, async t => {
  const { git, originOf, github, asked, prove, call, failed } = await ticket(t, ['app', 'web']);
  github('[ "$2" = merge ] && { echo "connection reset" >&2; exit 1; }; exit 0');
  await call('sync');
  await call('publish');
  prove();
  await failed('merge', /仓库 app 访问 GitHub 失败（gh pr merge）：connection reset/);
  github();
  const { status, repos } = await call('merge');
  assert.equal(status, 'merged');
  assert.deepEqual(repos.map(({ name, commit }) => [name, commit]), ['app', 'web'].map(name => [name, git(originOf(name), 'rev-parse', 'main')]));
  for (const name of ['app', 'web']) {
    assert.equal(asked(name).filter(line => line === 'pr merge').length, 1);
    assert.equal(git(originOf(name), 'branch', '--list', 'work'), '');
  }
});

test('a merged repository whose branch cannot be deleted stays merged, and the next one is merged too', T, async t => {
  const { git, originOf, github, prove, call } = await ticket(t, ['app', 'web']);
  git(originOf('app'), 'config', 'receive.denyDeletes', 'true');
  github();
  await call('sync');
  await call('publish');
  prove();
  const { status, repos } = await call('merge');
  assert.equal(status, 'merged');
  assert.deepEqual(repos.map(({ name, commit }) => [name, commit]), ['app', 'web'].map(name => [name, git(originOf(name), 'rev-parse', 'main')]));
  assert.match(repos[0]!.cleanup!, /仓库 app 推送失败（git push）/);
  assert.equal(repos[1]!.cleanup, undefined);
});

test('a fetch ended from outside keeps its own reason', T, async t => {
  const { program, realGit, failed } = await ticket(t);
  program('git', `case " $* " in *" fetch "*) kill -TERM $$;; esac; exec '${realGit}' "$@"`);
  await failed('sync', /仓库 app 拉代码失败（git fetch）：signal: SIGTERM/);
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
