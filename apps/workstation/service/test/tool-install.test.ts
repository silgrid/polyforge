// carries: apps/workstation/service/tool-install.ts
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import {
  download, fetchBytes, linuxArch, networkReason, passEnv, processStat, proxyKeys, readCapped, reapRecorded, redactedTail, runFile,
  runLong, signalGroup, StepFailure, urlCredentials,
} from '../tool-install.ts';
import type { Origin } from '../tool-install.ts';
import { procStartTime } from '../pi-extensions/common.ts';

const linux = { skip: process.platform !== 'linux' && 'needs /proc and process groups', timeout: 30_000 };
const origin: Origin = { host: 'example.test', name: 'Example', size: bytes => `${bytes} 字节`, stallHint: true };

async function scratch(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pf-tool-install-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A fetch answering `chunks` (then hanging when `hang`), honouring the request's signal like undici does. */
function fake(chunks: Uint8Array[], { status = 200, length, hang = false, url }: { status?: number; length?: number; hang?: boolean; url?: string } = {}) {
  const seen: { cancelled: boolean } = { cancelled: false };
  const request = (async (_input: string | URL | Request, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    let index = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { init?.signal?.addEventListener('abort', () => controller.error(init.signal!.reason), { once: true }); },
      async pull(controller) {
        if (index < chunks.length) return controller.enqueue(chunks[index++]);
        if (!hang) return controller.close();
        await new Promise(() => {});
      },
      cancel() { seen.cancelled = true; },
    });
    const response = new Response(body, { status, headers: length === undefined ? {} : { 'content-length': String(length) } });
    if (url) Object.defineProperty(response, 'url', { value: url });
    return response;
  }) as typeof fetch;
  return { request, seen };
}

async function failure(promise: Promise<unknown>): Promise<StepFailure> {
  try { await promise; } catch (error) {
    assert.ok(error instanceof StepFailure, String(error));
    return error;
  }
  assert.fail('expected a StepFailure');
}

test('redactedTail: ANSI, paths, masks in order, the last 40 lines and 8000 characters', () => {
  const masks = [[/\bsecret-[a-z0-9]{4,}/g, 'secret-***'], urlCredentials] as const;
  assert.equal(redactedTail('\x1b[31msecret-abcd1234\x1b[0m at https://u:p@h.example/x in /home/me/work  \n\n', masks, [['/home/me', '~']]),
    'secret-*** at https://***@h.example/x in ~/work');
  // ansi: false leaves escapes as they are; an empty or one-character path is not replaced.
  assert.equal(redactedTail('\x1b[1mok\x1b[0m /', [], [['/', 'root'], [undefined, 'x']], { ansi: false }), '\x1b[1mok\x1b[0m /');
  const lines = Array.from({ length: 50 }, (_, index) => `line ${index}`);
  assert.deepEqual(redactedTail(lines.join('\n'), []).split('\n'), lines.slice(10));
  assert.equal(redactedTail('x'.repeat(9000), []).length, 8000);
});

test('download: sha256, blake2s256 and sha512 of what arrived, the progress, a 0600 file', async t => {
  const dir = await scratch(t);
  const parts = [Buffer.from('hello '), Buffer.from('tool '), Buffer.from('install')];
  const whole = Buffer.concat(parts);
  const { request } = fake(parts, { length: whole.length });
  const progress: [number, number | undefined][] = [];
  const file = join(dir, 'out.tgz');
  const { digests, size } = await download(request, 'https://example.test/out.tgz', file, { origin, name: 'X', limit: 1024,
    downloadMs: 5000, stallMs: 5000, signal: new AbortController().signal, hashes: ['sha256', 'blake2s256', 'sha512'],
    progress: (received, total) => progress.push([received, total]) });
  assert.equal(size, whole.length);
  assert.deepEqual(readFileSync(file), whole);
  for (const hash of ['sha256', 'blake2s256', 'sha512']) assert.deepEqual(digests[hash], createHash(hash).update(whole).digest(), hash);
  // A single changed byte is a different sha256: the caller's comparison refuses it.
  assert.notDeepEqual(digests.sha256, createHash('sha256').update(Buffer.from('hello tool instal1')).digest());
  assert.deepEqual(progress, [[0, whole.length], [6, undefined], [11, undefined], [18, undefined]]);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  // The file must be new: a second download to it fails rather than overwrite.
  await assert.rejects(download(fake(parts).request, 'https://example.test/out.tgz', file, { origin, name: 'X', limit: 1024,
    downloadMs: 5000, stallMs: 5000, signal: new AbortController().signal, hashes: ['sha256'], progress: () => {} }), /EEXIST/);
});

test('download: refuses an announced or streamed size over the limit, an HTTP error, a non-https end, a stall', async t => {
  const dir = await scratch(t);
  const base = { origin, name: 'X', limit: 10, downloadMs: 5000, stallMs: 5000, signal: new AbortController().signal, hashes: ['sha256'],
    progress: () => {} };
  const announced = fake([Buffer.alloc(4)], { length: 11 });
  let error = await failure(download(announced.request, 'https://example.test/a', join(dir, 'a'), base));
  assert.equal(error.reason, 'download-failed');
  assert.equal(error.message, 'X 的安装包超过 0.0 MB，已拒绝下载。');
  assert.ok(announced.seen.cancelled);
  error = await failure(download(fake([Buffer.alloc(6), Buffer.alloc(6)]).request, 'https://example.test/b', join(dir, 'b'), base));
  assert.equal(error.message, 'X 的安装包超过 0.0 MB，已停止下载。');
  error = await failure(download(fake([], { status: 404 }).request, 'https://example.test/c', join(dir, 'c'), base));
  assert.equal(error.message, '下载 X 失败：Example 返回 HTTP 404。');
  error = await failure(download(fake([Buffer.alloc(1)], { url: 'http://example.test/d' }).request, 'https://example.test/d', join(dir, 'd'), base));
  assert.equal(error.message, '下载 X 失败：Example 返回 HTTP 200。');
  error = await failure(download(fake([Buffer.alloc(1)], { hang: true }).request, 'https://example.test/e', join(dir, 'e'),
    { ...base, stallMs: 200 }));
  assert.equal(error.message, '下载 X 已有 0 秒没有收到数据，已中止（已下载 0.0 MB）。请检查主机到 example.test 的网络后重试。');
  assert.match(error.detail ?? '', /^地址：https:\/\/example\.test\/e\n已下载 0\.0 MB\n错误：/);
  error = await failure(download(fake([Buffer.alloc(1)], { hang: true }).request, 'https://example.test/f', join(dir, 'f'),
    { ...base, origin: { ...origin, stallHint: false }, stallMs: 200 }));
  assert.equal(error.message, '下载 X 已有 0 秒没有收到数据，已中止（已下载 0.0 MB）。');
  // The caller's own cancel is passed on as it is, not turned into a failure.
  const abort = new AbortController();
  const pending = download(fake([Buffer.alloc(1)], { hang: true }).request, 'https://example.test/g', join(dir, 'g'), { ...base, signal: abort.signal });
  setTimeout(() => abort.abort(), 50);
  await assert.rejects(pending, (rejected: Error) => !(rejected instanceof StepFailure) && rejected.name === 'AbortError');
});

test('fetchBytes and readCapped: whole bodies up to the limit, the limit in the origin\'s words, network reasons', async () => {
  const signal = new AbortController().signal;
  assert.equal((await fetchBytes(fake([Buffer.from('ab'), Buffer.from('c')]).request, 'https://example.test/s', origin, '读取 S', 3, 5000, signal))
    .toString(), 'abc');
  let error = await failure(fetchBytes(fake([Buffer.from('ab'), Buffer.from('cd')]).request, 'https://example.test/s', origin, '读取 S', 3, 5000, signal));
  assert.equal(error.message, '读取 S失败：内容超过 3 字节。');
  error = await failure(fetchBytes(fake([], { status: 500 }).request, 'https://example.test/s', origin, '读取 S', 3, 5000, signal));
  assert.equal(error.message, '读取 S失败：Example 返回 HTTP 500。');
  const refused = (async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); }) as typeof fetch;
  error = await failure(fetchBytes(refused, 'https://example.test/s', origin, '读取 S', 3, 5000, signal));
  assert.equal(error.message, '读取 S失败：主机解析不了 example.test 的地址（DNS）（ENOTFOUND）。请检查主机网络或代理后重试。');
  assert.equal(error.detail, '地址：https://example.test/s\n错误：fetch failed');
  error = await failure(fetchBytes(fake([Buffer.alloc(1)], { hang: true }).request, 'https://example.test/s', origin, '读取 S', 3, 200, signal));
  assert.equal(error.message, '读取 S超过 0 秒没有完成，已中止。请检查主机到 example.test 的网络后重试。');

  assert.equal(await readCapped(null, 1).then(body => body?.length), 0);
  const capped = fake([Buffer.alloc(2), Buffer.alloc(2)], { hang: true });
  assert.equal(await readCapped((await capped.request('x')).body, 3), undefined);
  assert.ok(capped.seen.cancelled);
});

test('networkReason names the host, the TLS failure and an unknown cause', () => {
  assert.equal(networkReason('下载 X', Object.assign(new Error('x'), { cause: { code: 'CERT_HAS_EXPIRED' } }), 1000, 'h.test'),
    '下载 X失败：TLS 证书校验失败（CERT_HAS_EXPIRED）。请检查主机网络或代理后重试。');
  assert.equal(networkReason('下载 X', new Error('boom\nmore'), 1000, 'h.test'), '下载 X失败：boom。请检查主机网络或代理后重试。');
  assert.equal(networkReason('下载 X', Object.assign(new Error('t'), { name: 'TimeoutError' }), 120_000, 'h.test'),
    '下载 X超过 2 分钟没有完成，已中止。请检查主机到 h.test 的网络后重试。');
});

test('architectures and the passed-on environment', () => {
  assert.equal(linuxArch('linux', 'x64'), 'amd64');
  assert.equal(linuxArch('linux', 'arm64'), 'arm64');
  assert.equal(linuxArch('linux', 'ia32'), undefined);
  assert.equal(linuxArch('darwin', 'arm64'), undefined);
  assert.deepEqual(passEnv({ HOME: '/h' }, { HTTPS_PROXY: 'http://p', NO_PROXY: '', SECRET: 's' }, proxyKeys), { HOME: '/h', HTTPS_PROXY: 'http://p' });
});

test('runFile: exit codes, the time limit, a missing file', async () => {
  const env = { PATH: '/usr/bin:/bin' };
  assert.deepEqual(await runFile('sh', ['-c', 'echo out; echo err >&2'], { timeoutMs: 5000, env }), { code: 0, stdout: 'out\n', stderr: 'err\n', timedOut: false });
  assert.equal((await runFile('sh', ['-c', 'exit 3'], { timeoutMs: 5000, env })).code, 3);
  const slow = await runFile('sleep', ['5'], { timeoutMs: 100, env });
  assert.equal(slow.code, null);
  assert.equal(slow.timedOut, true);
  const missing = await runFile('/nonexistent/tool', [], { timeoutMs: 1000, env });
  assert.equal(missing.code, null);
  assert.equal(missing.timedOut, false);
  assert.match(missing.error ?? '', /ENOENT/);
});

/** Whether `pid` still runs (a zombie counts as gone). */
function running(pid: number): boolean {
  const stat = processStat(pid);
  return !!stat && stat.state !== 'Z' && stat.state !== 'X';
}

/** The live processes of process group `pgid` (field 5 of /proc/<pid>/stat). */
function groupMembers(pgid: number): number[] {
  const members: number[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (Number(fields[2]) === pgid && fields[0] !== 'Z' && fields[0] !== 'X') members.push(Number(name));
    } catch { /* gone meanwhile */ }
  }
  return members;
}

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) assert.fail('timed out waiting');
    await delay(20);
  }
}

/**
 * `promise`, or a failure naming `phase` after `ms`: each runLong below ends within its own limit (timeoutMs, then
 * SIGKILL two seconds on), so one that does not names the phase that hung instead of running into the test's timeout.
 */
async function within<T>(phase: string, promise: Promise<T>, ms = 15_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${phase}: not done within ${ms} ms`)), ms); });
  try { return await Promise.race([promise, late]); } finally { clearTimeout(timer); }
}

/** A detached shell whose own child (a grandchild of the test) prints its pid and sleeps. */
function family() {
  const child = spawn('sh', ['-c', 'sleep 30 >/dev/null 2>&1 & echo $!; wait'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const grandchild = new Promise<number>(resolve => child.stdout!.setEncoding('utf8').once('data', (text: string) => resolve(Number(text.trim()))));
  return { child, grandchild };
}

test('processStat and signalGroup: the whole process group goes, not only the child', linux, async t => {
  assert.equal(processStat(process.pid)?.state, 'R');
  assert.equal(processStat(2 ** 22 + 1), undefined);
  const { child, grandchild } = family();
  const pid = await grandchild;
  t.after(() => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ } });
  assert.ok(running(pid));
  const closed = new Promise(resolve => child.once('close', resolve));
  signalGroup(child, 'SIGTERM');
  await closed;
  await until(() => !running(pid));
  // An ended child is not signalled again (its pid may be reused).
  signalGroup(child, 'SIGKILL');
});

test('processStat reads state and start time past a command name holding spaces and parentheses', linux, async t => {
  const dir = await scratch(t);
  const name = join(dir, 'a) (b c');
  symlinkSync('/usr/bin/sleep', name);
  const child = spawn(name, ['30'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  const pid = child.pid!;
  await until(() => readFileSync(`/proc/${pid}/stat`, 'utf8').includes('(a) (b c)') && processStat(pid)?.state === 'S');
  const start = processStat(pid)!.start;
  assert.equal(String(procStartTime(pid)), start);
  // Field 22 counts clock ticks (100 a second on Linux) from boot: a shifted field would not land near now.
  const boot = Number(/^btime (\d+)$/m.exec(readFileSync('/proc/stat', 'utf8'))![1]);
  assert.ok(Math.abs(boot + Number(start) / 100 - Date.now() / 1000) < 30, `start ${start} is no start time`);
});

test('reapRecorded kills a recorded group only while the pid is still that process, and removes the record', linux, async t => {
  const dir = await scratch(t);
  const pidFile = join(dir, 'login.json');
  assert.equal(reapRecorded(pidFile), undefined);
  const { child, grandchild } = family();
  const pid = await grandchild;
  t.after(() => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ } });
  writeFileSync(pidFile, JSON.stringify({ pid: child.pid, start: 'another-start' }));
  assert.equal(reapRecorded(pidFile), undefined);
  assert.equal(existsSync(pidFile), false);
  assert.ok(running(pid) && running(child.pid!));
  writeFileSync(pidFile, JSON.stringify({ pid: child.pid, start: processStat(child.pid!)!.start }));
  assert.equal(reapRecorded(pidFile), child.pid);
  assert.equal(existsSync(pidFile), false);
  await until(() => !running(pid));
  writeFileSync(pidFile, 'not json');
  assert.equal(reapRecorded(pidFile), undefined);
  assert.equal(existsSync(pidFile), false);
});

test('runLong: output, the pid record while it runs, and its group stopped on cancel, timeout and overflow', linux, async t => {
  const dir = await scratch(t);
  const pidFile = join(dir, 'long.json');
  const base = { env: { PATH: '/usr/bin:/bin' }, timeoutMs: 10_000, maxOutput: 1024, pidFile, pidFileError: '[test] 无法记录' };
  const seen: string[] = [];
  const done = await within('exit 4', runLong('sh', ['-c', 'echo out; echo err >&2; exit 4'], { ...base, signal: new AbortController().signal,
    onOutput: (stdout, output) => seen.push(`${stdout}|${output}`) }));
  assert.equal(done.code, 4);
  assert.equal(done.stdout, 'out\n');
  assert.match(done.output, /out\n/);
  assert.match(done.output, /err\n/);
  assert.ok(seen.length >= 1);
  assert.equal(existsSync(pidFile), false);

  // Cancel: the recorded pid is the shell, its sleeping child goes with it.
  const abort = new AbortController();
  let grandchild = 0;
  t.after(() => { try { if (grandchild) process.kill(grandchild, 'SIGKILL'); } catch { /* gone */ } });
  const cancelled = runLong('sh', ['-c', 'sleep 30 >/dev/null 2>&1 & echo $!; wait'], { ...base, signal: abort.signal, onOutput: stdout => {
    grandchild ||= Number(stdout.trim());
  } });
  await until(() => grandchild > 0 && existsSync(pidFile));
  const recorded = JSON.parse(readFileSync(pidFile, 'utf8'));
  assert.equal(recorded.start, processStat(recorded.pid)?.start);
  abort.abort();
  const end = await within('cancel', cancelled);
  assert.equal(end.timedOut, false);
  assert.equal(end.signal, 'SIGTERM');
  await until(() => !running(grandchild));
  assert.equal(existsSync(pidFile), false);

  const late = await within('timeout', runLong('sleep', ['30'], { ...base, timeoutMs: 100, signal: new AbortController().signal, onOutput: () => {} }));
  assert.equal(late.timedOut, true);
  // Overflow stops it at once: not base's timeoutMs a few seconds on.
  const noisy = await within('overflow', runLong('sh', ['-c', 'yes | head -c 4096; sleep 30'], { ...base, signal: new AbortController().signal, onOutput: () => {} }));
  assert.equal(noisy.overflow, true);
  assert.equal(noisy.timedOut, false);
  assert.ok(noisy.output.length <= 1024);
  // Already cancelled: nothing starts.
  const gone = new AbortController();
  gone.abort();
  await assert.rejects(runLong('sh', ['-c', 'exit 0'], { ...base, signal: gone.signal, onOutput: () => {} }), { name: 'AbortError' });
  const missing = await within('missing', runLong('/nonexistent/tool', [], { ...base, signal: new AbortController().signal, onOutput: () => {} }));
  assert.equal(missing.code, null);
  assert.match(missing.error ?? '', /ENOENT/);
});

test('runLong: cancel and timeout reach the group after its leader exited, SIGKILL for a member ignoring SIGTERM', linux, async t => {
  const dir = await scratch(t);
  const pidFile = join(dir, 'long.json');
  const base = { env: { PATH: '/usr/bin:/bin' }, maxOutput: 1024, pidFile, pidFileError: '[test] 无法记录', onOutput: () => {} };
  // The leader exits at once; the member it leaves behind ignores SIGTERM and keeps the output pipes open.
  const script = '(trap "" TERM; sleep 30) & echo started';
  const leaders: number[] = [];
  t.after(() => { for (const pid of leaders) try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ } });
  const leaderGone = async () => {
    await until(() => existsSync(pidFile));
    const leader = Number(JSON.parse(readFileSync(pidFile, 'utf8')).pid);
    leaders.push(leader);
    await until(() => processStat(leader) === undefined && groupMembers(leader).length > 0);
    return leader;
  };
  // Within SIGKILL's two seconds plus room for a loaded machine, far short of the member's 30 s.
  const limit = 8000;

  const abort = new AbortController();
  const cancelled = runLong('sh', ['-c', script], { ...base, timeoutMs: 60_000, signal: abort.signal });
  const first = await leaderGone();
  let from = performance.now();
  abort.abort();
  const end = await within('cancel after the leader exited', cancelled, limit);
  assert.ok(performance.now() - from < limit);
  assert.equal(end.timedOut, false);
  assert.equal(end.stdout, 'started\n');
  await until(() => groupMembers(first).length === 0, 1000);
  assert.equal(existsSync(pidFile), false);

  from = performance.now();
  const timed = runLong('sh', ['-c', script], { ...base, timeoutMs: 1000, signal: new AbortController().signal });
  const second = await leaderGone();
  const late = await within('timeout after the leader exited', timed, limit);
  assert.ok(performance.now() - from < limit + 1000);
  assert.equal(late.timedOut, true);
  await until(() => groupMembers(second).length === 0, 1000);
});

test('runLong: a cancel returns even while a process that left the group holds the output open', linux, async t => {
  const dir = await scratch(t);
  const pidFile = join(dir, 'long.json');
  let escaped = 0;
  t.after(() => { try { if (escaped) process.kill(escaped, 'SIGKILL'); } catch { /* gone */ } });
  const abort = new AbortController();
  // setsid puts the sleep in a session of its own: no signal to the group reaches it, and it holds stdout and stderr.
  const held = runLong('sh', ['-c', 'setsid sleep 30 & echo $!'], { env: { PATH: '/usr/bin:/bin' }, maxOutput: 1024, pidFile,
    pidFileError: '[test] 无法记录', timeoutMs: 60_000, signal: abort.signal, onOutput: stdout => { escaped ||= Number(stdout.trim()); } });
  await until(() => escaped > 0);
  abort.abort();
  const from = performance.now();
  const end = await within('cancel with an escaped holder', held, 8000);
  assert.ok(performance.now() - from < 8000);
  assert.equal(end.timedOut, false);
  assert.equal(existsSync(pidFile), false);
});
